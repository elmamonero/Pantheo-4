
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
    thumbnail: data?.thumbnail || data?.thumb || data?.image || data?.cover || null,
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

// Pide a Stellar el enlace de descarga
async function getStellarData(youtubeUrl) {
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
            Accept: 'application/json'
          }
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}.`);
      }

      const json = await response.json();
      console.log(
        `[TESTPLAY] Stellar ${endpoint}:`,
        JSON.stringify(json).slice(0, 300)
      );

      const info = extractAudioUrl(json);

      if (!info.audioUrl) {
        throw new Error(json?.message || 'No devolvió enlace de descarga.');
      }

      return info;
    } catch (error) {
      console.warn(`[TESTPLAY] ${endpoint} falló:`, error.message);
      lastError = error;
    }
  }

  throw lastError;
}

// Descarga el archivo y lo convierte a MP3
async function downloadAudio(youtubeUrl, tempDir) {
  const info = await getStellarData(youtubeUrl);

  const inputPath = path.join(tempDir, 'orig.bin');
  const outputPath = path.join(tempDir, 'audio.mp3');

  const audioResponse = await fetchWithTimeout(
    info.audioUrl,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: '*/*'
      }
    },
    60000
  );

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

  // Si ffmpeg falla, se envía el archivo original como respaldo
  let finalPath = outputPath;

  try {
    await convertAudio(inputPath, outputPath);
  } catch (error) {
    console.warn('[TESTPLAY] ffmpeg falló, se usa el original:', error.message);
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

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'testplay-')
    );

    const result = await downloadAudio(url, tempDir);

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
    await m.reply(`⚠️ Aviso: ${error.message || 'Falló el audio.'}`);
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
