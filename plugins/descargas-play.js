import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

const RESOLVE_TIMEOUT = 12000;
const DOWNLOAD_TIMEOUT = 15000;

// Si la descarga actual no termina en este tiempo, se inicia otra desde el siguiente enlace
const HEDGE_DELAY_MS = 2500;
const MAX_PARALLEL_DOWNLOADS = 3;

// Espera máxima a que salga la ficha antes de enviar el audio
const CAPTION_MAX_WAIT_MS = 1500;

// acceptsQuery: la API puede recibir texto directamente (arranca sin esperar la búsqueda)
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
    acceptsQuery: true,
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
    acceptsQuery: true,
    getAudioUrl: data => data?.result?.mp3 || data?.mpz || data?.download,
    getTitle: data => data?.result?.title || data?.title,
    getThumb: data =>
      data?.result?.thumbnail || data?.result?.thumb || data?.thumbnail,
    getDuration: data =>
      data?.result?.duration_timestamp ||
      data?.result?.duration ||
      data?.duration,
    getAuthor: data => data?.result?.author,
    getVideoUrl: data => data?.result?.url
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

const sleep = milliseconds =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

// Timeout para la respuesta + señal externa para poder cancelar descargas perdedoras
async function fetchWithTimeout(url, options = {}, milliseconds) {
  const { signal, ...rest } = options;
  const controller = new AbortController();

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', () => controller.abort(), {
        once: true
      });
    }
  }

  const timeout = setTimeout(() => controller.abort(), milliseconds);

  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

// Busca por texto: yt-search y la página de YouTube compiten, gana la primera.
function searchYouTube(query) {
  const viaLibrary = (async () => {
    const results = await yts(query);
    const video = results?.videos?.[0];

    if (!video?.url) throw new Error('Sin resultados en yt-search.');

    return { url: video.url, data: video };
  })();

  const viaPage = (async () => {
    const response = await fetchWithTimeout(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
        }
      },
      10000
    );

    if (!response.ok) throw new Error(`HTTP ${response.status}.`);

    const html = await response.text();
    const match = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);

    if (!match) throw new Error('Sin resultados en la página.');

    return {
      url: `https://www.youtube.com/watch?v=${match[1]}`,
      data: null
    };
  })();

  // Evita errores sin capturar si la que pierde también falla
  viaLibrary.catch(() => {});
  viaPage.catch(() => {});

  return Promise.any([viaLibrary, viaPage]).catch(() => null);
}

// Detecta el formato real del archivo descargado para evitar convertir de más
async function sniffFormat(filePath) {
  const handle = await fs.promises.open(filePath, 'r');
  const buffer = Buffer.alloc(12);

  try {
    await handle.read(buffer, 0, 12, 0);
  } finally {
    await handle.close();
  }

  const isMp3 =
    buffer.subarray(0, 3).toString('latin1') === 'ID3' ||
    (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);

  if (isMp3) return 'mp3';

  const isM4a =
    buffer.subarray(4, 8).toString('latin1') === 'ftyp' &&
    buffer.subarray(8, 12).toString('latin1') === 'M4A ';

  if (isM4a) return 'm4a';

  return 'other';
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
      '-b:a', '128k',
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

// Fase 1: obtener solo el enlace de descarga (respuesta JSON, muy rápida)
async function resolveApi(api, input) {
  const startedAt = Date.now();
  const isPost = api.method === 'POST';

  const key = api.params
    ? `&key=${encodeURIComponent(api.params)}`
    : '';

  const endpoint = isPost
    ? api.url
    : `${api.url}${encodeURIComponent(input)}${key}`;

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
      ...(isPost ? { body: JSON.stringify(api.body(input)) } : {})
    },
    RESOLVE_TIMEOUT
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

  const resolveMs = Date.now() - startedAt;
  console.log(`[YT-PLAY] ${api.name} dio su enlace en ${resolveMs}ms.`);

  return {
    api,
    audioUrl,
    resolveMs,
    title: api.getTitle(data),
    thumbnail: api.getThumb(data),
    duration: formatDuration(api.getDuration(data)),
    author: api.getAuthor?.(data),
    videoUrl: api.getVideoUrl?.(data)
  };
}

// Fase 2: descargar el audio y solo convertir si hace falta
async function downloadResolved(resolved, index, tempDir, signal) {
  const startedAt = Date.now();
  const inputPath = path.join(tempDir, `orig-${index}.bin`);
  const outputPath = path.join(tempDir, `audio-${index}.mp3`);

  const audioResponse = await fetchWithTimeout(
    resolved.audioUrl,
    {
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: '*/*',
        Referer: 'https://savetube.vip/'
      }
    },
    DOWNLOAD_TIMEOUT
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

  const downloadMs = Date.now() - startedAt;
  const format = await sniffFormat(inputPath);

  // Si ya es MP3 o M4A, se envía tal cual (sin ffmpeg)
  if (format === 'mp3') {
    return {
      ...resolved,
      downloadMs,
      converted: false,
      filePath: inputPath,
      mimetype: 'audio/mpeg',
      ext: 'mp3'
    };
  }

  if (format === 'm4a') {
    return {
      ...resolved,
      downloadMs,
      converted: false,
      filePath: inputPath,
      mimetype: 'audio/mp4',
      ext: 'm4a'
    };
  }

  await convertAudioToMp3(inputPath, outputPath);

  return {
    ...resolved,
    downloadMs,
    converted: true,
    filePath: outputPath,
    mimetype: 'audio/mpeg',
    ext: 'mp3'
  };
}

/*
 * 1) Todas las APIs consultan su enlace al mismo tiempo (rápido).
 * 2) Se empieza a descargar del primer enlace que responda.
 * 3) Si esa descarga no termina en HEDGE_DELAY_MS, se lanza otra desde el
 *    siguiente enlace ya resuelto (hasta MAX_PARALLEL_DOWNLOADS a la vez).
 * 4) La primera descarga que termine gana y las demás se cancelan.
 *
 * Con texto, las APIs que aceptan búsqueda arrancan de inmediato,
 * sin esperar a que termine la búsqueda en YouTube.
 */
function getAudioFromApis({ url, text, urlPromise, tempDir, onFirstResolved }) {
  console.log('[YT-PLAY] Consultando todas las APIs al mismo tiempo...');

  return new Promise((resolve, reject) => {
    const queue = [];
    const active = new Map();
    let remaining = APIS.length;
    let finished = false;
    let notified = false;
    let hedgeTimer = null;

    const stopAll = () => {
      clearInterval(hedgeTimer);
      hedgeTimer = null;

      for (const controller of active.values()) {
        controller.abort();
      }

      active.clear();
    };

    const checkDead = () => {
      if (
        !finished &&
        remaining === 0 &&
        queue.length === 0 &&
        active.size === 0
      ) {
        finished = true;
        stopAll();
        reject(
          new Error('Ninguna fuente pudo completar la descarga a tiempo.')
        );
      }
    };

    const launch = () => {
      if (finished || active.size >= MAX_PARALLEL_DOWNLOADS) return;

      const next = queue.shift();
      if (!next) return;

      const controller = new AbortController();
      active.set(next.index, controller);

      downloadResolved(next.resolved, next.index, tempDir, controller.signal)
        .then(result => {
          if (finished) return;

          finished = true;
          stopAll();

          console.log(
            `[YT-PLAY] 🏆 API más rápida en entregar el audio: ${result.api.name} ` +
              `(enlace ${result.resolveMs}ms + descarga ${result.downloadMs}ms` +
              `${result.converted ? ' + conversión' : ', sin conversión'})`
          );

          resolve(result);
        })
        .catch(error => {
          active.delete(next.index);

          if (finished) return;

          console.warn(
            `[YT-PLAY] ${next.resolved.api.name} falló al descargar:`,
            error.message
          );

          launch();
          checkDead();
        });

      if (!hedgeTimer) {
        hedgeTimer = setInterval(launch, HEDGE_DELAY_MS);
      }
    };

    APIS.forEach((api, index) => {
      (async () => {
        let input = url;

        if (!input) {
          if (api.acceptsQuery) {
            input = text;
          } else {
            const found = await urlPromise;
            if (!found?.url) throw new Error('Sin URL de YouTube.');
            input = found.url;
          }
        }

        return resolveApi(api, input);
      })()
        .then(resolved => {
          if (finished) return;

          if (!notified) {
            notified = true;
            try {
              onFirstResolved?.(resolved);
            } catch {}
          }

          queue.push({ resolved, index });

          // Si no hay descargas en curso, arranca ya; si hay, entra como respaldo
          if (active.size === 0) launch();
        })
        .catch(error => {
          console.warn(`[YT-PLAY] ${api.name} falló al consultar:`, error.message);
        })
        .finally(() => {
          remaining--;
          checkDead();
        });
    });
  });
}

const handler = async (m, { conn, args }) => {
  const query = args.join(' ').trim();

  if (!query) {
    return m.reply(
      '¿Qué canción buscamos hoy? Ingresa el nombre o el enlace.'
    );
  }

  const startedAt = Date.now();
  let tempDir;

  try {
    await m.react('🎧').catch(() => {});

    // Acepta enlace, ID de 11 caracteres o texto
    let url = getYouTubeUrl(query);

    if (!url) {
      const directId = extractYouTubeId(query);
      if (directId) {
        url = `https://www.youtube.com/watch?v=${directId}`;
      }
    }

    // Con texto, la búsqueda corre en paralelo a las APIs
    const urlPromise = url
      ? Promise.resolve({ url, data: null })
      : searchYouTube(query);

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'play-mp3-')
    );

    let captionSent = null;
    let sentTitle = null;
    let finalUrl = url;

    const sendCaption = async resolved => {
      // Si la API ya trajo autor y enlace, no se espera a la búsqueda
      const found =
        resolved.videoUrl && resolved.author ? null : await urlPromise;
      const searchData = found?.data || null;
      finalUrl = found?.url || resolved.videoUrl || url || '';

      const title =
        cleanTitle(resolved.title || searchData?.title) || 'Audio';

      sentTitle = title;

      const thumbnail =
        resolved.thumbnail || searchData?.thumbnail || searchData?.image;

      const duration = resolved.duration !== '00:00'
        ? resolved.duration
        : searchData?.timestamp || '00:00';

      const channel =
        searchData?.author?.name || resolved.author || 'Canal de YouTube';

      const caption =
        `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖬𝗎𝗌𝗂𝖼 (MP3)* 」───\n\n` +
        `◈ *${title}*\n\n` +
        `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${duration}\n` +
        `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
        (finalUrl ? `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${finalUrl}\n` : '') +
        `\n⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡𝗈𝗍`;

      if (thumbnail) {
        await conn.sendMessage(
          m.chat,
          { image: { url: thumbnail }, caption },
          { quoted: m }
        ).catch(() => m.reply(caption));
      } else {
        await m.reply(caption);
      }
    };

    // La ficha se envía apenas hay datos, mientras el audio aún se descarga
    const result = await getAudioFromApis({
      url,
      text: query,
      urlPromise,
      tempDir,
      onFirstResolved: resolved => {
        captionSent = sendCaption(resolved).catch(() => null);
      }
    });

    // El audio no espera a que termine de subirse la miniatura (máx. 1.5 s)
    if (captionSent) {
      await Promise.race([captionSent, sleep(CAPTION_MAX_WAIT_MS)]);
    }

    const title = cleanTitle(result.title) || sentTitle || 'Audio';

    const safeTitle = String(title)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .trim()
      .slice(0, 150) || 'Audio';

    await conn.sendMessage(
      m.chat,
      {
        audio: { url: result.filePath },
        mimetype: result.mimetype,
        fileName: `${safeTitle}.${result.ext}`,
        ptt: false
      },
      { quoted: m }
    );

    console.log(
      `[YT-PLAY] ✅ Audio enviado por ${result.api.name} en ${Date.now() - startedAt}ms en total.`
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
