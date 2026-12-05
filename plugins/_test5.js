import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

const APIKEY = 'Egoista-Stellar';
const BASE = 'https://api.stellarwa.xyz';

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

// Endpoints de Stellar (se prueban en orden hasta que uno funcione)
const ENDPOINTS = ['/dl/ytmp3v2', '/dl/ytmp3'];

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

// Guarda mensajes de depuración para enviarlos por el chat si hay error
function addDebug(debug, message) {
  console.log('[TESTPLAY]', message);
  debug.push(message);
}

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

function getVideoId(url) {
  return (
    String(url).match(
      /(?:v=|youtu\.be\/|shorts\/|embed\/)([a-zA-Z0-9_-]{11})/
    )?.[1] || null
  );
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

// Detecta si un buffer es un archivo de audio/video por sus primeros bytes
function isMediaBuffer(buf) {
  if (!buf || buf.length < 12) return false;

  const head4 = buf.toString('latin1', 0, 4);
  const mid4 = buf.toString('latin1', 4, 8);

  return (
    head4.startsWith('ID3') ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) || // MP3 frame
    mid4 === 'ftyp' || // MP4 / M4A
    head4 === 'OggS' ||
    head4 === 'RIFF' ||
    head4 === 'fLaC' ||
    (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) // WebM
  );
}

// Saca el enlace de descarga sin importar cómo lo devuelva Stellar
function extractAudioUrl(json) {
  const data = json?.result || json?.data || json;

  let dl =
    data?.dl ||
    data?.download ||
    data?.url ||
    data?.audio ||
    data?.media ||
    data?.mp3 ||
    data?.link;

  if (Array.isArray(dl)) dl = dl[0]?.url || dl[0];
  if (dl && typeof dl === 'object') dl = dl.url || dl.download;

  return {
    audioUrl: typeof dl === 'string' ? dl : null,
    title: data?.title || data?.name || null,
    thumbnail:
      data?.thumbnail || data?.thumb || data?.image || data?.cover || null,
    duration: data?.duration || null
  };
}

// Convierte a MP3 (compatible con iPhone y Android)
async function convertAudio(inputPath, outputPath) {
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
    throw new Error('El audio convertido está vacío.');
  }
}

// Pide a Stellar el audio. Devuelve { audioUrl, ... } o { buffer, ... }
async function getStellarData(youtubeUrl, debug) {
  let lastError = new Error('Stellar no respondió.');

  for (const endpoint of ENDPOINTS) {
    try {
      const query = new URLSearchParams({
        url: youtubeUrl,
        key: APIKEY
      }).toString();

      const response = await fetchWithTimeout(
        `${BASE}${endpoint}?${query}`,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            Accept: '*/*'
          }
        },
        90000
      );

      const contentType = response.headers.get('content-type') || 'desconocido';
      const encoding = response.headers.get('content-encoding') || 'ninguno';

      addDebug(
        debug,
        `${endpoint} → HTTP ${response.status} | tipo: ${contentType} | encoding: ${encoding}`
      );

      const buffer = Buffer.from(await response.arrayBuffer());

      if (!response.ok) {
        const preview = buffer.toString('utf8', 0, 200).replace(/\s+/g, ' ');
        throw new Error(`HTTP ${response.status}. ${preview}`);
      }

      if (buffer.length === 0) {
        throw new Error('Respuesta vacía.');
      }

      const firstChar = buffer.toString('utf8', 0, 20).trim()[0];
      const looksJson = firstChar === '{' || firstChar === '[';

      // Caso 1: la API devolvió JSON
      if (looksJson) {
        let json;

        try {
          json = JSON.parse(buffer.toString('utf8'));
        } catch {
          throw new Error('JSON inválido en la respuesta.');
        }

        addDebug(debug, `${endpoint} JSON: ${JSON.stringify(json).slice(0, 300)}`);

        const info = extractAudioUrl(json);

        if (!info.audioUrl) {
          throw new Error(json?.message || 'No devolvió enlace de descarga.');
        }

        return info;
      }

      // Caso 2: la API devolvió el archivo de audio directo
      if (
        isMediaBuffer(buffer) ||
        /audio|video|octet-stream/i.test(contentType)
      ) {
        if (buffer.length > MAX_SIZE_BYTES) {
          throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
        }

        addDebug(
          debug,
          `${endpoint} devolvió audio directo (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`
        );

        return { buffer, title: null, thumbnail: null, duration: null };
      }

      // Caso 3: algo que no entendemos
      const hex = buffer.subarray(0, 16).toString('hex');
      throw new Error(
        `Respuesta desconocida (${buffer.length} bytes, hex inicial: ${hex}).`
      );
    } catch (error) {
      addDebug(debug, `${endpoint} falló: ${error.message}`);
      lastError = error;
    }
  }

  throw lastError;
}

// Obtiene el audio y lo convierte a MP3
async function downloadAudio(youtubeUrl, tempDir, debug) {
  const info = await getStellarData(youtubeUrl, debug);

  const inputPath = path.join(tempDir, 'orig.bin');
  const outputPath = path.join(tempDir, 'audio.mp3');

  if (info.buffer) {
    // La API ya entregó el archivo
    await fs.promises.writeFile(inputPath, info.buffer);
  } else {
    // La API entregó un enlace: hay que descargarlo
    const audioResponse = await fetchWithTimeout(
      info.audioUrl,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Accept: '*/*'
        }
      },
      90000
    );

    addDebug(debug, `Descarga del enlace → HTTP ${audioResponse.status}`);

    if (!audioResponse.ok) {
      throw new Error(`Descarga HTTP ${audioResponse.status}.`);
    }

    const declaredSize = Number(audioResponse.headers.get('content-length'));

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
  }

  // Si ffmpeg falla, se envía el archivo original como respaldo
  let finalPath = outputPath;

  try {
    await convertAudio(inputPath, outputPath);
  } catch (error) {
    addDebug(debug, `ffmpeg falló, se usa el original: ${error.message}`);
    finalPath = inputPath;
  }

  return {
    filePath: finalPath,
    title: info.title,
    thumbnail: info.thumbnail,
    duration: formatDuration(info.duration)
  };
}

const handler = async (m, { conn, args }) => {
  const query = args.join(' ').trim();

  if (!query) {
    return m.reply(
      '¿Qué canción buscamos hoy? Ingresa el nombre o el enlace.\n\nEjemplo: .testplay diles - bad bunny'
    );
  }

  const debug = [];
  let tempDir;

  try {
    await m.react('🎧').catch(() => {});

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

    addDebug(debug, `Video: ${url}`);

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'testplay-')
    );

    const result = await downloadAudio(url, tempDir, debug);

    const title =
      cleanTitle(result.title || searchData?.title) || 'Audio';

    const videoId = getVideoId(url);

    const thumbnail =
      searchData?.thumbnail ||
      searchData?.image ||
      result.thumbnail ||
      (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null);

    const duration =
      result.duration !== '00:00'
        ? result.duration
        : searchData?.timestamp || '00:00';

    const channel = searchData?.author?.name || 'Canal de YouTube';

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖬𝗎𝗌𝗂𝖼* 」───\n\n` +
      `◈ *${title}*\n\n` +
      `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${duration}\n` +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡𝗈𝗍`;

    if (thumbnail) {
      await conn
        .sendMessage(
          m.chat,
          { image: { url: thumbnail }, caption },
          { quoted: m }
        )
        .catch(() => m.reply(caption));
    } else {
      await m.reply(caption);
    }

    const safeTitle =
      String(title)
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
    console.error('[TESTPLAY] Error:', error);
    await m.react('❌').catch(() => {});

    // Envía el error y el detalle por el chat
    const report =
      `⚠️ *Error en .testplay*\n\n` +
      `${error.message || 'Falló el audio.'}\n\n` +
      `📋 *Detalle:*\n` +
      (debug.length ? debug.join('\n') : 'Sin detalle.') +
      (error.stack
        ? `\n\n🧩 *Stack:*\n${String(error.stack).split('\n').slice(0, 4).join('\n')}`
        : '');

    await m.reply(report.slice(0, 3500));
  } finally {
    if (tempDir) {
      await fs.promises
        .rm(tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
};

handler.help = ['testplay <nombre|URL>'];
handler.command = ['testplay'];
handler.tags = ['descargas'];

export default handler;
