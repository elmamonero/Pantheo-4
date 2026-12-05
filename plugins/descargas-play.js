import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

// Pon false cuando ya no quieras ver los tiempos en el chat
const SHOW_TIMES = true;

// Tiempo entre la tarjeta del video y el audio (en milisegundos)
const CARD_AUDIO_DELAY_MS = 2000;

const MAX_SIZE_MB = 250;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const MIN_AUDIO_BYTES = 20 * 1024; // menos de esto no es un audio real
const ATTEMPT_TIMEOUT_MS = 60_000; // tiempo máximo por cada API

// Caché: si piden la misma canción otra vez, se envía al instante
const CACHE_DIR = path.join(os.tmpdir(), 'play-cache');
const CACHE_MAX_FILES = 40;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas

const APIKEY = 'Egoista-Stellar';
const BASE = 'https://api.stellarwa.xyz';

const APIS = [
  {
    name: 'Stellar',
    url: `${BASE}/dl/ytmp3?url=`,
    params: APIKEY,
    getAudioUrl: data =>
      data?.result?.dl ||
      data?.result?.download ||
      data?.data?.download ||
      data?.download ||
      data?.dl,
    getTitle: data =>
      data?.result?.title || data?.data?.title || data?.title,
    getThumb: data =>
      data?.result?.thumbnail || data?.data?.thumbnail || data?.thumbnail,
    getDuration: data =>
      data?.result?.duration || data?.data?.duration || data?.duration
  },
  {
    name: 'OrbitX',
    method: 'POST',
    url: 'https://api.orbitxspace.com/youtube-mp3',
    headers: {
      apikey:
        process.env.ORBITX_KEY ||
        'sk_cec1e9cf-74bb-408f-9845-f1c4cf36843e'
    },
    body: youtubeUrl => ({ url: youtubeUrl, format: 'mp3' }),
    getAudioUrl: data => data?.result?.media,
    getTitle: data => data?.result?.title,
    getThumb: data => data?.result?.cover,
    getDuration: data => data?.result?.duration
  },
  {
    name: 'Russellxz',
    method: 'POST',
    url: 'https://api.orbitxspace.com/youtube-mp3',
    headers: {
      apikey: process.env.RUSSELLXZ_KEY || 'Russellxz'
    },
    body: youtubeUrl => ({ url: youtubeUrl, format: 'mp3' }),
    getAudioUrl: data => data?.result?.media,
    getTitle: data => data?.result?.title,
    getThumb: data => data?.result?.cover,
    getDuration: data => data?.result?.duration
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
    // (1080p h264), [HD], {4K 60fps}, etc.
    .replace(
      new RegExp(
        `[\\(\\[\\{]\\s*${tag}(?:[\\s,/|·-]+${tag})*\\s*[\\)\\]\\}]`,
        'gi'
      ),
      ''
    )
    // etiquetas sueltas
    .replace(new RegExp(`\\b${tag}\\b`, 'gi'), '')
    // paréntesis o corchetes que hayan quedado vacíos
    .replace(/[\(\[\{]\s*[\)\]\}]/g, '')
    // espacios dobles y separadores colgando al final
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

function secondsSince(start) {
  return ((Date.now() - start) / 1000).toFixed(1);
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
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

// Descarga una imagen pequeña a memoria (para la portada)
async function fetchBuffer(url, milliseconds = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), milliseconds);

  try {
    const response = await fetch(url, { signal: controller.signal });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timeout);
  }
}

// ¿Los primeros bytes corresponden a un MP3?
function isMp3Buffer(buf) {
  if (!buf || buf.length < 4) return false;

  return (
    buf.toString('latin1', 0, 3) === 'ID3' ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  );
}

async function readHead(filePath, size = 12) {
  const head = Buffer.alloc(size);
  const fd = await fs.promises.open(filePath, 'r');

  try {
    await fd.read(head, 0, size, 0);
  } finally {
    await fd.close();
  }

  return head;
}

// ───────────────────────── CACHÉ ─────────────────────────

const cacheMeta = new Map(); // key -> { filePath, title, thumbnail, duration, time }
const inflight = new Map(); // key -> promesa en curso (evita descargar 2 veces lo mismo)

try {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
} catch {}

function cacheKey(url) {
  return (
    getVideoId(url) ||
    crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)
  );
}

function removeFromCache(key) {
  const meta = cacheMeta.get(key);
  cacheMeta.delete(key);

  if (meta?.filePath) {
    fs.promises.unlink(meta.filePath).catch(() => {});
  }
}

function getCached(key) {
  const meta = cacheMeta.get(key);

  if (!meta) return null;

  if (
    Date.now() - meta.time > CACHE_TTL_MS ||
    !fs.existsSync(meta.filePath)
  ) {
    removeFromCache(key);
    return null;
  }

  // Lo movemos al final (más reciente)
  cacheMeta.delete(key);
  cacheMeta.set(key, meta);

  return meta;
}

async function moveFile(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch {
    await fs.promises.copyFile(from, to);
  }
}

async function saveToCache(key, fromPath, meta) {
  await fs.promises.mkdir(CACHE_DIR, { recursive: true });

  const dest = path.join(CACHE_DIR, `${key}.mp3`);
  await moveFile(fromPath, dest);

  cacheMeta.delete(key);
  cacheMeta.set(key, { ...meta, filePath: dest, time: Date.now() });

  // Limpieza de entradas viejas
  for (const [k, v] of cacheMeta) {
    if (Date.now() - v.time > CACHE_TTL_MS) removeFromCache(k);
  }

  while (cacheMeta.size > CACHE_MAX_FILES) {
    removeFromCache(cacheMeta.keys().next().value);
  }

  return dest;
}

// ───────────────────────── DESCARGA ─────────────────────────

// Convierte a MP3 (compatible con iPhone y Android)
async function convertAudio(inputPath, outputPath, signal) {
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
    { timeout: 180_000, maxBuffer: 1024 * 1024, signal }
  );

  const stats = await fs.promises.stat(outputPath);

  if (stats.size === 0) {
    throw new Error('El audio convertido está vacío.');
  }
}

// Guarda el cuerpo de una respuesta en un archivo, con límite de tamaño
async function saveBody(response, filePath) {
  const declaredSize = Number(response.headers.get('content-length'));

  if (declaredSize > MAX_SIZE_BYTES) {
    throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
  }

  const file = await fs.promises.open(filePath, 'w');
  let downloaded = 0;

  try {
    for await (const chunk of response.body) {
      downloaded += chunk.length;

      if (downloaded > MAX_SIZE_BYTES) {
        throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
      }

      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }

  if (downloaded < MIN_AUDIO_BYTES) {
    throw new Error('Descarga vacía o demasiado pequeña.');
  }

  return downloaded;
}

async function downloadSingleApi(api, index, youtubeUrl, tempDir, masterSignal) {
  const inputPath = path.join(tempDir, `orig-${index}.bin`);
  const outputPath = path.join(tempDir, `audio-${index}.mp3`);

  // Cada intento se cancela si otra API ya ganó o si se pasa del tiempo
  const ctl = new AbortController();
  const abort = () => ctl.abort();

  if (masterSignal.aborted) abort();
  masterSignal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ATTEMPT_TIMEOUT_MS);

  const started = Date.now();

  try {
    const isPost = api.method === 'POST';

    const key = api.params
      ? `&key=${encodeURIComponent(api.params)}`
      : '';

    const endpoint = isPost
      ? api.url
      : `${api.url}${encodeURIComponent(youtubeUrl)}${key}`;

    const response = await fetch(endpoint, {
      method: isPost ? 'POST' : 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: '*/*',
        ...(isPost ? { 'Content-Type': 'application/json' } : {}),
        ...(api.headers || {})
      },
      ...(isPost ? { body: JSON.stringify(api.body(youtubeUrl)) } : {}),
      signal: ctl.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}.`);
    }

    const contentType = (
      response.headers.get('content-type') || ''
    ).toLowerCase();

    let meta = { title: null, thumbnail: null, duration: null };
    let mediaResponse;

    if (/json|text/.test(contentType)) {
      // La API devolvió JSON con un enlace de descarga
      const raw = await response.text();
      let data;

      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error('La respuesta no es JSON válido.');
      }

      const audioUrl = api.getAudioUrl(data);

      if (!audioUrl) {
        throw new Error(data?.message || 'No devolvió enlace de descarga.');
      }

      meta = {
        title: api.getTitle(data),
        thumbnail: api.getThumb(data),
        duration: formatDuration(api.getDuration(data))
      };

      mediaResponse = await fetch(audioUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Accept: '*/*',
          Referer: 'https://savetube.vip/'
        },
        signal: ctl.signal
      });

      if (!mediaResponse.ok) {
        throw new Error(`CDN HTTP ${mediaResponse.status}.`);
      }
    } else {
      // La API devolvió el audio directo (como Stellar)
      mediaResponse = response;
    }

    await saveBody(mediaResponse, inputPath);

    // Si ya es MP3 no hace falta convertir (ahorra varios segundos)
    let finalPath = inputPath;

    if (!isMp3Buffer(await readHead(inputPath))) {
      await convertAudio(inputPath, outputPath, ctl.signal);
      finalPath = outputPath;
    }

    return {
      apiName: api.name,
      filePath: finalPath,
      title: meta.title,
      thumbnail: meta.thumbnail,
      duration: meta.duration || '00:00',
      elapsed: secondsSince(started)
    };
  } finally {
    clearTimeout(timer);
    masterSignal.removeEventListener('abort', abort);
  }
}

async function getAudioFromApis(youtubeUrl, tempDir) {
  const master = new AbortController();
  const failures = [];

  const attempts = APIS.map((api, index) =>
    downloadSingleApi(api, index, youtubeUrl, tempDir, master.signal).catch(
      error => {
        // Las canceladas porque otra ganó no cuentan como fallo
        if (!master.signal.aborted) {
          const reason =
            error?.name === 'AbortError'
              ? 'Se pasó del tiempo.'
              : error?.message || 'Error desconocido.';

          failures.push(`• ${api.name}: ${reason}`);
          console.warn(`[YT-PLAY] ${api.name} falló:`, reason);
        }

        throw error;
      }
    )
  );

  try {
    const result = await Promise.any(attempts);
    console.log(
      `[YT-PLAY] Ganó ${result.apiName} en ${result.elapsed}s`
    );
    master.abort(); // cancela las demás para no gastar internet ni CPU
    return result;
  } catch {
    master.abort();
    throw new Error(
      `Ninguna fuente pudo completar la descarga.\n${failures.join('\n')}`
    );
  }
}

// Devuelve el audio desde la caché o lo descarga (una sola vez por video)
async function getAudio(url) {
  const key = cacheKey(url);

  const cached = getCached(key);

  if (cached) {
    return { ...cached, apiName: 'Caché', elapsed: '0.0' };
  }

  if (inflight.has(key)) {
    return inflight.get(key);
  }

  const promise = (async () => {
    const tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'play-')
    );

    try {
      const result = await getAudioFromApis(url, tempDir);

      const filePath = await saveToCache(key, result.filePath, {
        title: result.title,
        thumbnail: result.thumbnail,
        duration: result.duration
      });

      return { ...result, filePath };
    } finally {
      await fs.promises
        .rm(tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  })();

  inflight.set(key, promise);

  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}

// ───────────────────────── HANDLER ─────────────────────────

const handler = async (m, { conn, args }) => {
  const query = args.join(' ').trim();

  if (!query) {
    return m.reply(
      '¿Qué canción buscamos hoy? Ingresa el nombre o el enlace.'
    );
  }

  const times = {};
  const totalStart = Date.now();

  try {
    await m.react('🎧').catch(() => {});

    let url = getYouTubeUrl(query);
    let searchData = null;
    let infoPromise = null;

    if (!url) {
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

    // La descarga del audio empieza YA
    const audioStart = Date.now();
    const audioPromise = getAudio(url).then(result => {
      times.audio = secondsSince(audioStart);
      return result;
    });
    audioPromise.catch(() => {}); // evita aviso de promesa sin manejar

    if (infoPromise) {
      searchData = await infoPromise;
    }

    // Mientras el audio se descarga, preparamos la portada en memoria
    const videoId = getVideoId(url);

    const earlyThumb =
      searchData?.thumbnail ||
      searchData?.image ||
      (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null);

    const thumbPromise = earlyThumb
      ? fetchBuffer(earlyThumb).catch(() => null)
      : Promise.resolve(null);

    // Esperamos a que el audio esté listo antes de mostrar nada
    const audio = await audioPromise;
    const thumbBuffer = await thumbPromise;

    const title =
      cleanTitle(searchData?.title || audio.title) || 'Audio';

    const thumbnail = earlyThumb || audio.thumbnail;

    const duration =
      searchData?.timestamp ||
      (audio.duration && audio.duration !== '00:00'
        ? audio.duration
        : null) ||
      '00:00';

    const channel = searchData?.author?.name || 'Canal de YouTube';

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖬𝗎𝗌𝗂𝖼* 」───\n\n` +
      `◈ *${title}*\n\n` +
      `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${duration}\n` +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡𝗈𝗍`;

    // 1) Tarjeta con la información del video
    if (thumbBuffer || thumbnail) {
      await conn
        .sendMessage(
          m.chat,
          {
            image: thumbBuffer || { url: thumbnail },
            caption
          },
          { quoted: m }
        )
        .catch(() => m.reply(caption));
    } else {
      await m.reply(caption);
    }

    // 2) El audio sale poco después de la tarjeta
    await sleep(CARD_AUDIO_DELAY_MS);

    const safeTitle =
      String(title)
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .slice(0, 150) || 'Audio';

    const sendStart = Date.now();

    await conn.sendMessage(
      m.chat,
      {
        audio: { url: audio.filePath },
        mimetype: 'audio/mpeg',
        fileName: `${safeTitle}.mp3`,
        ptt: false
      },
      { quoted: m }
    );

    times.send = secondsSince(sendStart);

    await m.react('✅').catch(() => {});

    if (SHOW_TIMES) {
      const lines = [
        times.search ? `🔎 Búsqueda YouTube: ${times.search}s` : null,
        `🏁 Fuente: ${audio.apiName} (${times.audio || audio.elapsed}s)`,
        `📤 Envío a WhatsApp: ${times.send}s`,
        `⏱️ Total: ${secondsSince(totalStart)}s`
      ].filter(Boolean);

      await m.reply(lines.join('\n'));
    }
  } catch (error) {
    console.error('[YT-PLAY] Error:', error);
    await m.react('❌').catch(() => {});

    // Envía el error con el detalle por el chat
    await m.reply(
      `⚠️ *Error en .play*\n\n${error.message || 'Falló el audio.'}`.slice(
        0,
        3500
      )
    );
  }
};

handler.help = ['play <nombre|URL>'];
handler.command = ['play'];
handler.tags = ['descargas'];

export default handler;
