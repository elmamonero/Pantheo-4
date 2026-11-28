import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yts from 'yt-search';

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

// Si el video pesa más de esto, se envía como documento
const DOCUMENT_THRESHOLD_BYTES = 70 * 1024 * 1024;

// Calidad preferida
const QUALITY = '720';

// Reintentos cuando la API responde sin enlace
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 4000;

const API_ORIGIN = 'https://api.orbitxspace.com';
const API_URL = `${API_ORIGIN}/youtube-mp4`;

// Orden = prioridad: primero tu key, luego Russellxz
const APIS = [
  {
    name: 'OrbitX',
    key:
      process.env.ORBITX_KEY ||
      'sk_cec1e9cf-74bb-408f-9845-f1c4cf36843e'
  },
  {
    name: 'Russellxz',
    key: process.env.RUSSELLXZ_KEY || 'Russellxz'
  }
];

// Se prueba primero la calidad fija; si no hay enlace, la calidad por defecto de la API
const REQUEST_VARIANTS = [
  { quality: QUALITY, build: url => ({ url, quality: QUALITY }) },
  { quality: null, build: url => ({ url }) }
];

// Etiquetas técnicas que no queremos ver en el título
const QUALITY_TAGS = [
  '(?:2160|1440|1080|720|480|360|240|144)p(?:60|30)?',
  '(?:4|8)k',
  'f?hd',
  'uhd',
  'hq',
  'audio\\s*hq',
  '\\d{2,3}\\s*fps',
  'h\\.?26[45]',
  'x26[45]',
  'hevc',
  'avc1?',
  'vp0?9',
  'mp[34]',
  'webm'
].join('|');

function cleanTitle(title) {
  const tag = `(?:${QUALITY_TAGS})`;

  return String(title || '')
    .replace(
      new RegExp(
        `[\\(\\[\\{]\\s*${tag}(?:[\\s,/|·-]+${tag})*\\s*[\\)\\]\\}]`,
        'gi'
      ),
      ''
    )
    .replace(new RegExp(`\\b${tag}\\b`, 'gi'), '')
    .replace(/[\(\[\{]\s*[\)\]\}]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*[-–|·]\s*$/, '')
    .trim();
}

function getYouTubeUrl(value) {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();

    const ok = ['http:', 'https:'].includes(parsed.protocol);
    const isYouTube =
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com');

    return ok && isYouTube ? parsed.href : null;
  } catch {
    return null;
  }
}

const sleep = milliseconds =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

// Claves que normalmente contienen el enlace de descarga (en orden de prioridad)
const PREFERRED_KEYS = [
  'media',
  'download',
  'downloadurl',
  'download_url',
  'dl',
  'link',
  'file',
  'video',
  'url'
];

// Claves que NO son el video (miniaturas, portadas, etc.)
const IGNORED_KEYS = [
  'thumbnail',
  'thumb',
  'cover',
  'image',
  'poster',
  'avatar',
  'icon'
];

function isIgnoredValue(value) {
  return /ytimg\.com|youtube\.com|youtu\.be/i.test(value);
}

// Busca el enlace: primero result.media (según la documentación), luego en toda la respuesta
function findDownloadUrl(root) {
  const media = root?.result?.media;

  if (typeof media === 'string' && /^https?:\/\//i.test(media)) {
    return media;
  }

  const candidates = [];

  const walk = (node, key = '') => {
    if (node == null) return;

    if (typeof node === 'string') {
      const lowerKey = key.toLowerCase();

      if (IGNORED_KEYS.includes(lowerKey)) return;

      const isAbsolute = /^https?:\/\//i.test(node);
      const isRelative = node.startsWith('/') && node.length > 1;

      if (isAbsolute && !isIgnoredValue(node)) {
        candidates.push({ key: lowerKey, value: node });
      } else if (isRelative && PREFERRED_KEYS.includes(lowerKey)) {
        candidates.push({ key: lowerKey, value: API_ORIGIN + node });
      }

      return;
    }

    if (Array.isArray(node)) {
      node.forEach(item => walk(item, key));
      return;
    }

    if (typeof node === 'object') {
      for (const [childKey, childValue] of Object.entries(node)) {
        walk(childValue, childKey);
      }
    }
  };

  walk(root);

  if (candidates.length === 0) return null;

  const score = candidate => {
    const index = PREFERRED_KEYS.indexOf(candidate.key);
    return index === -1 ? PREFERRED_KEYS.length : index;
  };

  candidates.sort((a, b) => score(a) - score(b));

  return candidates[0].value;
}

async function fetchWithTimeout(url, options, milliseconds) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), milliseconds);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

// Pide el enlace: prueba cada variante y reintenta si la API responde sin enlace
async function requestVideoLink(api, youtubeUrl) {
  let lastData = null;
  let lastError = null;

  for (const variant of REQUEST_VARIANTS) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const response = await fetchWithTimeout(
          API_URL,
          {
            method: 'POST',
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
              Accept: 'application/json',
              'Content-Type': 'application/json',
              apikey: api.key
            },
            body: JSON.stringify(variant.build(youtubeUrl))
          },
          45000
        );

        if (!response.ok) {
          const httpError = new Error(`HTTP ${response.status}.`);
          httpError.status = response.status;
          throw httpError;
        }

        const data = await response.json();

        if (data?.status === false) {
          throw new Error(data?.message || 'La API respondió con error.');
        }

        const videoUrl = findDownloadUrl(data);

        if (videoUrl) {
          const quality =
            variant.quality ||
            data?.result?.defaults?.video_quality ||
            'por defecto';

          console.log(
            `[YT-MP4] ${api.name}: enlace obtenido (${quality}, intento ${attempt}).`
          );

          return { data, videoUrl, quality };
        }

        lastData = data;
        lastError = new Error('No devolvió enlace de descarga.');
      } catch (error) {
        lastError = error;

        // Key inválida o sin permiso: no tiene sentido reintentar
        if (error.status === 401 || error.status === 403) {
          throw error;
        }
      }

      if (attempt < MAX_ATTEMPTS) {
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  if (lastData) {
    // Muestra la respuesta real para poder ajustar el plugin
    console.warn(
      `[YT-MP4] Respuesta de ${api.name} sin enlace:`,
      JSON.stringify(lastData).slice(0, 1500)
    );
  }

  throw lastError || new Error('No devolvió enlace de descarga.');
}

async function downloadFromApi(api, youtubeUrl, tempDir) {
  const filePath = path.join(tempDir, `video-${api.name}.mp4`);

  const { data, videoUrl, quality } = await requestVideoLink(api, youtubeUrl);
  const result = data?.result || {};

  // 120 segundos para descargar el video desde el CDN
  const videoResponse = await fetchWithTimeout(
    videoUrl,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: '*/*'
      }
    },
    120000
  );

  if (!videoResponse.ok) {
    throw new Error(`CDN HTTP ${videoResponse.status}.`);
  }

  const declaredSize = Number(videoResponse.headers.get('content-length'));

  if (declaredSize > MAX_SIZE_BYTES) {
    throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
  }

  const file = await fs.promises.open(filePath, 'w');
  let downloaded = 0;

  try {
    for await (const chunk of videoResponse.body) {
      downloaded += chunk.length;

      if (downloaded > MAX_SIZE_BYTES) {
        throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
      }

      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }

  if (downloaded === 0) {
    throw new Error('Descarga vacía.');
  }

  return {
    apiName: api.name,
    filePath,
    size: downloaded,
    quality,
    title: result.title,
    author: result.author?.name,
    thumbnail: result.thumbnail || result.cover
  };
}

// Prueba las APIs en orden: si una falla, pasa a la siguiente
async function getVideoFromApis(youtubeUrl, tempDir) {
  const errors = [];

  for (const api of APIS) {
    try {
      console.log(`[YT-MP4] Probando ${api.name}...`);
      const result = await downloadFromApi(api, youtubeUrl, tempDir);
      console.log(`[YT-MP4] Descargado con ${api.name}.`);
      return result;
    } catch (error) {
      console.warn(`[YT-MP4] ${api.name} falló:`, error.message);
      errors.push(`${api.name}: ${error.message}`);
    }
  }

  throw new Error(
    'Ninguna fuente pudo descargar el video.\n' + errors.join('\n')
  );
}

const handler = async (m, { conn, args }) => {
  const query = args.join(' ').trim();

  if (!query) {
    return m.reply(
      '¿Qué video buscamos hoy? Ingresa el nombre o el enlace.\n\n' +
      'Ejemplos:\n' +
      '• .play2 komang raim laode\n' +
      '• .mp4 https://youtu.be/fKRtnMYMW08'
    );
  }

  let tempDir;

  try {
    await m.react('🎬').catch(() => {});

    // Si es enlace de YouTube se usa directo; si es texto, se busca
    let url = getYouTubeUrl(query);
    let searchData = null;

    if (!url) {
      const results = await yts(query);

      searchData = results?.videos?.[0] || null;

      if (!searchData?.url) {
        await m.react('❌').catch(() => {});
        return m.reply('No encontré resultados para esa búsqueda.');
      }

      url = searchData.url;
    }

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'mp4-')
    );

    const result = await getVideoFromApis(url, tempDir);

    const title =
      cleanTitle(result.title || searchData?.title) || 'Video';

    const channel =
      result.author || searchData?.author?.name || 'Canal de YouTube';

    const qualityLabel = /^\d+$/.test(result.quality)
      ? `${result.quality}p`
      : result.quality;

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖵𝗂𝖽𝖾𝗈* 」───\n\n` +
      `◈ *${title}*\n\n` +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🎞️ *𝖢𝖺𝗅𝗂𝖽𝖺𝖽:* ${qualityLabel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡ot`;

    const safeTitle = String(title)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .trim()
      .slice(0, 150) || 'Video';

    if (result.size > DOCUMENT_THRESHOLD_BYTES) {
      await conn.sendMessage(
        m.chat,
        {
          document: { url: result.filePath },
          mimetype: 'video/mp4',
          fileName: `${safeTitle}.mp4`,
          caption
        },
        { quoted: m }
      );
    } else {
      await conn.sendMessage(
        m.chat,
        {
          video: { url: result.filePath },
          mimetype: 'video/mp4',
          fileName: `${safeTitle}.mp4`,
          caption
        },
        { quoted: m }
      );
    }

    await m.react('✅').catch(() => {});
  } catch (error) {
    console.error('[YT-MP4] Error:', error);
    await m.react('❌').catch(() => {});
    await m.reply(`⚠️ Aviso: ${error.message || 'Falló el video.'}`);
  } finally {
    if (tempDir) {
      await fs.promises.rm(tempDir, {
        recursive: true,
        force: true
      }).catch(() => {});
    }
  }
};

handler.help = ['play2 <nombre|URL>', 'mp4 <nombre|URL>', 'playvideo <nombre|URL>', 'ytmp4 <nombre|URL>'];
handler.command = ['play2', 'mp4', 'playvideo', 'ytmp4'];
handler.tags = ['descargas'];

export default handler;
