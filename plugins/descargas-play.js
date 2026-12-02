import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

const APIS = [
  {
    name: 'OrbitX',
    method: 'POST',
    url: 'https://api.orbitxspace.com/youtube',
    headers: {
      apikey:
        process.env.ORBITX_KEY ||
        'sk_cec1e9cf-74bb-408f-9845-f1c4cf36843e'
    },
    body: youtubeUrl => ({ url: youtubeUrl, type: 'audio' }),
    getAudioUrl: data => data?.result?.media || data?.result?.url || data?.url,
    getTitle: data => data?.result?.title || data?.title,
    getThumb: data =>
      data?.result?.cover || data?.result?.thumbnail || data?.thumbnail,
    getDuration: data => data?.result?.duration || data?.duration
  },
  {
    name: 'Delirius-Download',
    url: 'https://api.delirius.online/download/ytmp3?url=',
    getAudioUrl: data =>
      data?.data?.download ||
      data?.download ||
      data?.result?.download ||
      data?.data?.url,
    getTitle: data =>
      data?.data?.title || data?.title || data?.result?.title,
    getThumb: data =>
      data?.data?.image ||
      data?.data?.thumbnail ||
      data?.thumbnail ||
      data?.result?.thumb,
    getDuration: data =>
      data?.data?.duration || data?.duration || data?.result?.duration
  },
  {
    name: 'Stellar-v2-Yuki',
    url: 'https://api.stellarwa.xyz/dl/ytmp3?url=',
    params: 'stellarwa-2026.xyz@maia@20-12-2025',
    getAudioUrl: data =>
      data?.result?.dl || data?.data?.download || data?.download,
    getTitle: data =>
      data?.result?.title || data?.data?.title || data?.title,
    getThumb: data =>
      data?.result?.thumbnail || data?.data?.thumbnail || data?.thumbnail,
    getDuration: data =>
      data?.result?.duration || data?.data?.duration || data?.duration
  },
  {
    name: 'Yuki',
    url: 'https://api.yuki-wabot.my.id/dl/youtubeplay?query=',
    params: 'YukiBot-MD',
    getAudioUrl: data =>
      data?.result?.dl || data?.data?.download || data?.download,
    getTitle: data =>
      data?.result?.title || data?.data?.title || data?.title,
    getThumb: data =>
      data?.result?.thumbnail || data?.data?.thumbnail || data?.thumbnail,
    getDuration: data =>
      data?.result?.duration || data?.data?.duration || data?.duration
  },
  {
    name: 'FAA-ytplay',
    url: 'https://api-faa.my.id/faa/ytplay?query=',
    getAudioUrl: data => data?.result?.mp3 || data?.mpz || data?.download,
    getTitle: data => data?.result?.title || data?.title,
    getThumb: data =>
      data?.result?.thumbnail || data?.result?.thumb || data?.thumbnail,
    getDuration: data => data?.result?.duration || data?.duration
  }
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

function formatDuration(duration) {
  if (!duration) return '00:00';

  if (typeof duration === 'string' && duration.includes(':')) {
    return duration;
  }

  const seconds = Math.floor(Number(duration));

  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '00:00';
  }

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;

  if (hours > 0) {
    return [
      hours,
      String(minutes).padStart(2, '0'),
      String(rest).padStart(2, '0')
    ].join(':');
  }

  return `${minutes}:${String(rest).padStart(2, '0')}`;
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

function extractYouTubeId(value) {
  const match = String(value || '').match(
    /(?:v=|\/shorts\/|\/live\/|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  if (match) return match[1];

  const trimmed = String(value || '').trim();
  return /^[A-Za-z0-9_-]{11}$/.test(trimmed) ? trimmed : null;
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

// Busca por texto: primero yt-search y, si falla, directo en YouTube.
async function searchYouTube(query) {
  // 1) yt-search
  try {
    const results = await yts(query);
    const video = results?.videos?.[0];

    if (video?.url) {
      return { url: video.url, data: video };
    }
  } catch (error) {
    console.warn('[YT-PLAY] Falló yt-search:', error.message);
  }

  // 2) Respaldo: página de resultados de YouTube (solo videos)
  try {
    const response = await fetchWithTimeout(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
        }
      },
      15000
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}.`);
    }

    const html = await response.text();
    const match = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);

    if (match) {
      return {
        url: `https://www.youtube.com/watch?v=${match[1]}`,
        data: null
      };
    }
  } catch (error) {
    console.warn('[YT-PLAY] Falló la búsqueda de respaldo:', error.message);
  }

  return null;
}

async function convertAudioToMp3(inputPath, outputPath) {
  await execFileAsync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-i', inputPath,
      '-map', '0:a:0',
      '-vn',
      '-c:a', 'libmp3lame',
      '-b:a', '192k',
      '-ar', '44100',
      '-ac', '2',
      outputPath
    ],
    { timeout: 180_000, maxBuffer: 1024 * 1024 }
  );

  const stats = await fs.promises.stat(outputPath);

  if (stats.size === 0) {
    throw new Error('El MP3 convertido está vacío.');
  }
}

async function downloadSingleApi(api, index, youtubeUrl, tempDir) {
  const inputPath = path.join(tempDir, `orig-${index}.bin`);
  const outputPath = path.join(tempDir, `audio-${index}.mp3`);

  const isPost = api.method === 'POST';

  const key = api.params
    ? `&key=${encodeURIComponent(api.params)}`
    : '';

  const endpoint = isPost
    ? api.url
    : `${api.url}${encodeURIComponent(youtubeUrl)}${key}`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: isPost ? 'POST' : 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: 'application/json',
        ...(isPost ? { 'Content-Type': 'application/json' } : {}),
        ...(api.headers || {})
      },
      ...(isPost ? { body: JSON.stringify(api.body(youtubeUrl)) } : {})
    },
    20000
  );

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}.`);
  }

  const data = await response.json();

  if (data && data.status === false) {
    throw new Error(data.message || 'La API devolvió status false.');
  }

  const audioUrl = api.getAudioUrl(data);

  if (!audioUrl) {
    throw new Error('No devolvió enlace de descarga.');
  }

  const audioResponse = await fetchWithTimeout(
    audioUrl,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: '*/*',
        Referer: 'https://savetube.vip/'
      }
    },
    20000
  );

  if (!audioResponse.ok) {
    throw new Error(`CDN HTTP ${audioResponse.status}.`);
  }

  const declaredSize = Number(
    audioResponse.headers.get('content-length')
  );

  if (declaredSize > MAX_SIZE_BYTES) {
    throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
  }

  const file = await fs.promises.open(inputPath, 'w');
  let downloaded = 0;

  try {
    for await (const chunk of audioResponse.body) {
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

  await convertAudioToMp3(inputPath, outputPath);

  return {
    apiName: api.name,
    filePath: outputPath,
    title: api.getTitle(data),
    thumbnail: api.getThumb(data),
    duration: formatDuration(api.getDuration(data))
  };
}

async function getAudioFromApis(youtubeUrl, tempDir) {
  console.log('[YT-PLAY] Iniciando carrera simultánea de 20s entre todas las APIs...');

  const promises = APIS.map((api, index) =>
    downloadSingleApi(api, index, youtubeUrl, tempDir).catch(error => {
      console.warn(`[YT-PLAY] ${api.name} falló en la carrera:`, error.message);
      throw error;
    })
  );

  try {
    const result = await Promise.any(promises);
    console.log(`[YT-PLAY] ¡Ganó la carrera ${result.apiName}!`);
    return result;
  } catch {
    throw new Error('Ninguna fuente pudo completar la descarga y conversión a MP3 a tiempo.');
  }
}

const handler = async (m, { conn, args }) => {
  const query = args.join(' ').trim();

  if (!query) {
    return m.reply(
      '¿Qué canción buscamos hoy? Ingresa el nombre o el enlace.'
    );
  }

  let tempDir;

  try {
    await m.react('🎧').catch(() => {});

    // Acepta enlace, ID de 11 caracteres o texto
    let url = getYouTubeUrl(query);
    let searchData = null;

    if (!url) {
      const directId = extractYouTubeId(query);
      if (directId) {
        url = `https://www.youtube.com/watch?v=${directId}`;
      }
    }

    if (!url) {
      const found = await searchYouTube(query);

      if (!found) {
        await m.react('❌').catch(() => {});
        return m.reply(
          'No encontré resultados en YouTube para esa búsqueda. Prueba con otro nombre o envía el enlace directo.'
        );
      }

      url = found.url;
      searchData = found.data;
    }

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'play-mp3-')
    );

    const result = await getAudioFromApis(url, tempDir);

    const title =
      cleanTitle(result.title || searchData?.title) || 'Audio';

    const thumbnail = result.thumbnail ||
      searchData?.thumbnail ||
      searchData?.image;

    const duration = result.duration !== '00:00'
      ? result.duration
      : searchData?.timestamp || '00:00';

    const channel = searchData?.author?.name || 'Canal de YouTube';

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖬𝗎𝗌𝗂𝖼 (MP3)* 」───\n\n` +
      `◈ *${title}*\n\n` +
      `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${duration}\n` +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡𝗈𝗍`;

    if (thumbnail) {
      await conn.sendMessage(
        m.chat,
        { image: { url: thumbnail }, caption },
        { quoted: m }
      ).catch(() => m.reply(caption));
    } else {
      await m.reply(caption);
    }

    const safeTitle = String(title)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .trim()
      .slice(0, 150) || 'Audio';

    await conn.sendMessage(
      m.chat,
      {
        audio: { url: result.filePath },
        mimetype: 'audio/mpeg',
        fileName: `${safeTitle}.mp3`,
        ptt: false
      },
      { quoted: m }
    );

    await m.react('✅').catch(() => {});
  } catch (error) {
    console.error('[YT-PLAY] Error:', error);
    await m.react('❌').catch(() => {});
    await m.reply(`⚠️ Aviso: ${error.message || 'Falló la descarga del MP3.'}`);
  } finally {
    if (tempDir) {
      await fs.promises.rm(tempDir, {
        recursive: true,
        force: true
      }).catch(() => {});
    }
  }
};

handler.help = ['play <nombre|URL>'];
handler.command = ['play'];
handler.tags = ['descargas'];

export default handler;
