import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

const APIKEY = 'Egoista-Stellar';
const BASE = 'https://api.stellarwa.xyz';
const ENDPOINT = '/dl/ytmp3';

// Pon false cuando ya no quieras ver los tiempos en el chat
const SHOW_TIMES = true;

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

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

// Segundos transcurridos desde un instante
function secondsSince(start) {
  return ((Date.now() - start) / 1000).toFixed(1);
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

// ¿El buffer es un MP3 válido? (ID3 o frame MPEG)
function isMp3Buffer(buf) {
  if (!buf || buf.length < 4) return false;

  return (
    buf.toString('latin1', 0, 3) === 'ID3' ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  );
}

// ¿El buffer es un archivo de audio/video conocido?
function isMediaBuffer(buf) {
  if (!buf || buf.length < 12) return false;

  const head4 = buf.toString('latin1', 0, 4);
  const mid4 = buf.toString('latin1', 4, 8);

  return (
    isMp3Buffer(buf) ||
    mid4 === 'ftyp' || // MP4 / M4A
    head4 === 'OggS' ||
    head4 === 'RIFF' ||
    head4 === 'fLaC' ||
    (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) // WebM
  );
}

// Saca el enlace de descarga si la API devuelve JSON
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

// Pide a Stellar el audio. Devuelve { buffer } o { audioUrl }
async function getStellarData(youtubeUrl, debug) {
  const query = new URLSearchParams({
    url: youtubeUrl,
    key: APIKEY
  }).toString();

  const response = await fetchWithTimeout(
    `${BASE}${ENDPOINT}?${query}`,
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

  addDebug(
    debug,
    `${ENDPOINT} -> HTTP ${response.status} | tipo: ${contentType}`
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

  // Caso 1: la API devolvió JSON con un enlace
  if (looksJson) {
    let json;

    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new Error('JSON inválido en la respuesta.');
    }

    addDebug(debug, `JSON: ${JSON.stringify(json).slice(0, 300)}`);

    const info = extractAudioUrl(json);

    if (!info.audioUrl) {
      throw new Error(json?.message || 'No devolvió enlace de descarga.');
    }

    return info;
  }

  // Caso 2: la API devolvió el audio directo
  if (isMediaBuffer(buffer) || /audio|video|octet-stream/i.test(contentType)) {
    if (buffer.length > MAX_SIZE_BYTES) {
      throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
    }

    addDebug(
      debug,
      `Audio directo (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`
    );

    return { buffer };
  }

  // Caso 3: respuesta desconocida
  const hex = buffer.subarray(0, 16).toString('hex');
  throw new Error(
    `Respuesta desconocida (${buffer.length} bytes, hex inicial: ${hex}).`
  );
}

// Obtiene el audio y lo deja listo como MP3
async function downloadAudio(youtubeUrl, tempDir, debug, times) {
  const apiStart = Date.now();
  const info = await getStellarData(youtubeUrl, debug);
  times.api = secondsSince(apiStart);

  const inputPath = path.join(tempDir, 'orig.bin');
  const outputPath = path.join(tempDir, 'audio.mp3');

  if (info.buffer) {
    await fs.promises.writeFile(inputPath, info.buffer);
  } else {
    const dlStart = Date.now();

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

    addDebug(debug, `Descarga del enlace -> HTTP ${audioResponse.status}`);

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

    times.download = secondsSince(dlStart);
  }

  // Si ya es MP3, no hace falta convertir (ahorra tiempo)
  const head = Buffer.alloc(12);
  const fd = await fs.promises.open(inputPath, 'r');

  try {
    await fd.read(head, 0, 12, 0);
  } finally {
    await fd.close();
  }

  if (isMp3Buffer(head)) {
    addDebug(debug, 'Ya es MP3, se omite la conversión.');
    return {
      filePath: inputPath,
      title: info.title,
      thumbnail: info.thumbnail,
      duration: formatDuration(info.duration)
    };
  }

  // Si no es MP3 se convierte; si ffmpeg falla, se envía el original
  const convertStart = Date.now();
  let finalPath = outputPath;

  try {
    await convertAudio(inputPath, outputPath);
    times.ffmpeg = secondsSince(convertStart);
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
  const times = {};
  const totalStart = Date.now();
  let tempDir;

  try {
    await m.react('🎧').catch(() => {});

    let url = getYouTubeUrl(query);
    let searchData = null;
    let infoPromise = null;

    if (!url) {
      // Búsqueda por nombre
      const searchStart = Date.now();
      const results = await yts(query);
      times.search = secondsSince(searchStart);

      searchData = results?.videos?.[0] || null;

      if (!searchData?.url) {
        await m.react('❌').catch(() => {});
        return m.reply('No encontré resultados para esa búsqueda.');
      }

      url = searchData.url;
    } else {
      // Enlace directo: los datos del video se piden en paralelo
      const id = getVideoId(url);

      if (id) {
        infoPromise = yts({ videoId: id }).catch(() => null);
      }
    }

    addDebug(debug, `Video: ${url}`);

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'testplay-')
    );

    // La descarga empieza YA, sin esperar la tarjeta
    const downloadPromise = downloadAudio(url, tempDir, debug, times);
    downloadPromise.catch(() => {}); // evita aviso de promesa sin manejar

    if (infoPromise) {
      searchData = await infoPromise;
    }

    const videoId = getVideoId(url);

    const title = cleanTitle(searchData?.title) || 'Audio';

    const thumbnail =
      searchData?.thumbnail ||
      searchData?.image ||
      (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null);

    const duration = searchData?.timestamp || '00:00';
    const channel = searchData?.author?.name || 'Canal de YouTube';

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖬𝗎𝗌𝗂𝖼* 」───\n\n` +
      `◈ *${title}*\n\n` +
      `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${duration}\n` +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡𝗈𝗍`;

    // La tarjeta se envía mientras el audio se descarga
    const cardPromise = thumbnail
      ? conn
          .sendMessage(
            m.chat,
            { image: { url: thumbnail }, caption },
            { quoted: m }
          )
          .catch(() => m.reply(caption))
      : m.reply(caption);

    const [result] = await Promise.all([downloadPromise, cardPromise]);

    const safeTitle =
      String(title)
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .slice(0, 150) || 'Audio';

    const sendStart = Date.now();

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

    times.send = secondsSince(sendStart);

    await m.react('✅').catch(() => {});

    // Tiempos de cada paso por el chat
    if (SHOW_TIMES) {
      const lines = [
        times.search ? `🔎 Búsqueda YouTube: ${times.search}s` : null,
        times.api ? `🌐 API Stellar: ${times.api}s` : null,
        times.download ? `⬇️ Descarga del enlace: ${times.download}s` : null,
        times.ffmpeg ? `🎛️ Conversión ffmpeg: ${times.ffmpeg}s` : null,
        times.send ? `📤 Envío a WhatsApp: ${times.send}s` : null,
        `⏱️ Total: ${secondsSince(totalStart)}s`
      ].filter(Boolean);

      await m.reply(lines.join('\n'));
    }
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
