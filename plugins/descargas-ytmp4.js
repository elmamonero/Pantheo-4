import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import yts from 'yt-search';

const execFileAsync = promisify(execFile);

const MAX_SIZE_MB = 200;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;

// Si el video pesa más de esto, se envía como documento
const DOCUMENT_THRESHOLD_BYTES = 70 * 1024 * 1024;

// Calidad que se pide a la API. Valores que acepta: 360 y 720 (480 da "Calidad inválida").
// 360 = más rápido y liviano | 720 = mejor imagen pero más lento
const QUALITY = '360';

// Altura máxima al recodificar (nunca agranda el video, solo lo reduce si hace falta)
const MAX_HEIGHT = 360;

// true = siempre recodificar (lento, pero a prueba de todo)
// false = solo se recodifica si hace falta (videos fragmentados o incompatibles)
const FORCE_REENCODE = false;

// Los videos fragmentados (DASH) hacen que WhatsApp se quede en 0:00 aunque se haga remux.
// false = los fragmentados se recodifican directo (recomendado)
// true  = se intenta remux primero (rápido, pero puede dejar el video en 0:00)
const REMUX_FRAGMENTED = false;

// Velocidad/peso de la recodificación
// ultrafast = el más rápido (archivo algo más grande) | veryfast = más lento y más pequeño
const RECODE_PRESET = 'ultrafast';
const RECODE_CRF = '28';

// true = enviar siempre como documento (se descarga y se reproduce desde la galería)
const SEND_AS_DOCUMENT = false;

const API_BASE = 'https://api.orbitxspace.com';
const API_RESOLVE = `${API_BASE}/youtube/resolve`;

// /youtube/resolve no responde hasta que el archivo está listo: puede tardar minutos
const RESOLVE_TIMEOUT = 300000;
const DOWNLOAD_TIMEOUT = 300000;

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

async function fetchWithTimeout(url, options, milliseconds) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), milliseconds);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function isApiUrl(url = '') {
  try {
    return new URL(url).host === new URL(API_BASE).host;
  } catch {
    return false;
  }
}

function absolutize(url) {
  if (!url || typeof url !== 'string') return '';
  return url.startsWith('/') ? API_BASE + url : url;
}

// Segundos transcurridos desde un instante (para los logs de tiempos)
function secondsSince(start) {
  return ((Date.now() - start) / 1000).toFixed(1);
}

// media llega como { direct, dl_inline, dl_download }: se prueban en ese orden
function mediaCandidates(result) {
  const media = result?.media;

  if (typeof media === 'string') {
    return [absolutize(media)].filter(Boolean);
  }

  const urls = [
    absolutize(media?.direct),
    absolutize(media?.dl_download),
    absolutize(media?.dl_inline),
    absolutize(media?.url || media?.download),
    absolutize(result?.url || result?.download)
  ];

  return [...new Set(urls.filter(Boolean))];
}

// Solo confirma que el contenedor es MP4, no qué códecs lleva dentro
function isMp4(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(12);

    try {
      fs.readSync(fd, buffer, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }

    return buffer.slice(4, 8).toString('latin1') === 'ftyp';
  } catch {
    return false;
  }
}

// ---------- compatibilidad con WhatsApp ----------

// Lee los datos del video, del audio y la duración total
async function probeFile(filePath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries',
      'stream=codec_type,codec_name,profile,level,pix_fmt,avg_frame_rate,width,height:format=duration',
      '-of', 'json',
      filePath
    ],
    { timeout: 30000, maxBuffer: 1024 * 1024 }
  );

  const data = JSON.parse(stdout);
  const streams = data?.streams || [];
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  const duration = Number(data?.format?.duration) || 0;

  return { video, audio, duration };
}

// Revisa la estructura del MP4:
//  - fastStart: el índice (moov) está antes de los datos (mdat)
//  - fragmented: tiene fragmentos (moof). WhatsApp se queda en 0:00 con estos
function inspectMp4(filePath) {
  let fd;

  const info = { fastStart: false, fragmented: false };

  try {
    fd = fs.openSync(filePath, 'r');
    const total = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(16);

    let pos = 0;
    let moovAt = -1;
    let mdatAt = -1;

    while (pos + 8 <= total) {
      fs.readSync(fd, buf, 0, 16, pos);

      let size = buf.readUInt32BE(0);
      const type = buf.toString('latin1', 4, 8);

      if (type === 'moov' && moovAt === -1) moovAt = pos;
      if (type === 'mdat' && mdatAt === -1) mdatAt = pos;

      if (type === 'moof' || type === 'sidx') {
        info.fragmented = true;
        break;
      }

      if (size === 1) size = Number(buf.readBigUInt64BE(8));
      else if (size === 0) break;

      if (size < 8) break;

      pos += size;
    }

    info.fastStart = moovAt !== -1 && (mdatAt === -1 || moovAt < mdatAt);
  } catch {
    // se deja el resultado por defecto (no confiable)
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  return info;
}

// Comprueba que el archivo final sí se va a reproducir en WhatsApp
async function validateOutput(filePath) {
  if (!isMp4(filePath)) return false;

  const structure = inspectMp4(filePath);

  if (structure.fragmented || !structure.fastStart) return false;

  try {
    const info = await probeFile(filePath);
    return Boolean(info.video) && info.duration > 0;
  } catch {
    return false;
  }
}

// Convierte "135540000/5653147" en un número de fps
function parseFps(value) {
  const [num, den] = String(value || '0/1').split('/').map(Number);
  return den ? num / den : 0;
}

// FPS constante estándar para la recodificación (24, 25 o 30)
function targetFps(fps) {
  if (!fps || fps < 1) return 30;
  if (fps <= 24.5) return 24;
  if (fps <= 27) return 25;
  return 30;
}

// Deja el video como WhatsApp lo necesita, con lo mínimo de trabajo posible
async function makeCompatible(inputPath, outputPath) {
  let videoOk = false;
  let audioOk = false;
  let alreadyGood = false;
  let fragmented = false;
  let fps = 0;

  try {
    const info = await probeFile(inputPath);
    const structure = inspectMp4(inputPath);

    fragmented = structure.fragmented;
    fps = parseFps(info.video?.avg_frame_rate);

    console.log(
      '[YT-MP4] Original:',
      `video=${info.video?.codec_name}`,
      `perfil=${info.video?.profile}`,
      `nivel=${info.video?.level}`,
      `pix_fmt=${info.video?.pix_fmt}`,
      `fps=${fps.toFixed(3)}`,
      `${info.video?.width}x${info.video?.height}`,
      `| audio=${info.audio?.codec_name}`,
      `| duración=${info.duration}s`,
      `| fragmentado=${structure.fragmented}`,
      `| faststart=${structure.fastStart}`
    );

    videoOk =
      !FORCE_REENCODE &&
      info.video?.codec_name === 'h264' &&
      info.video?.pix_fmt === 'yuv420p' &&
      /^(constrained baseline|baseline|main|high)$/i.test(info.video?.profile || '') &&
      Number(info.video?.level) > 0 &&
      Number(info.video?.level) <= 42 &&
      fps > 0 &&
      fps <= 60 &&
      info.video?.width % 2 === 0 &&
      info.video?.height % 2 === 0;

    audioOk = !info.audio || info.audio.codec_name === 'aac';

    // Ya es perfecto: normal (no fragmentado), con duración e índice al inicio
    alreadyGood =
      videoOk &&
      audioOk &&
      info.duration > 0 &&
      !structure.fragmented &&
      structure.fastStart &&
      isMp4(inputPath);
  } catch (error) {
    console.warn('[YT-MP4] No se pudo leer el archivo (¿ffprobe?):', error.message);
  }

  // 0) Ya es compatible: no se toca nada (instantáneo)
  if (alreadyGood) {
    const stats = await fs.promises.stat(inputPath);
    return { filePath: inputPath, size: stats.size, mode: 'direct' };
  }

  const base = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-fflags', '+genpts',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?'
  ];

  const attempts = [];

  // 1) Remux (copia el video, tarda segundos). Con videos fragmentados no sirve en WhatsApp,
  //    por eso solo se intenta si NO está fragmentado o si REMUX_FRAGMENTED = true
  if (videoOk && (!fragmented || REMUX_FRAGMENTED)) {
    attempts.push({
      mode: audioOk ? 'remux' : 'remux+audio',
      timeout: 120000,
      args: [
        ...base,
        '-map_metadata', '-1',
        '-c:v', 'copy',
        '-tag:v', 'avc1',
        ...(audioOk
          ? ['-c:a', 'copy']
          : ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2']),
        '-avoid_negative_ts', 'make_zero',
        '-movflags', '+faststart',
        outputPath
      ]
    });
  }

  // 2) Recodificar: regenera todos los tiempos (así WhatsApp sí reproduce el video)
  //    Se reduce a MAX_HEIGHT como máximo (nunca se agranda) y se mantienen medidas pares
  attempts.push({
    mode: 'recode',
    timeout: 600000,
    args: [
      ...base,
      '-map_metadata', '-1',
      '-vf', `scale=-2:min(${MAX_HEIGHT}\\,ih),format=yuv420p`,
      '-r', String(targetFps(fps)),
      '-c:v', 'libx264',
      '-profile:v', 'main',
      '-level:v', '4.1',
      '-preset', RECODE_PRESET,
      '-crf', RECODE_CRF,
      '-threads', '0',
      '-video_track_timescale', '90000',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-ac', '2',
      '-max_muxing_queue_size', '1024',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      outputPath
    ]
  });

  let lastError;

  for (const attempt of attempts) {
    try {
      console.log(`[YT-MP4] Preparando video para WhatsApp (${attempt.mode})...`);

      await execFileAsync('ffmpeg', attempt.args, {
        timeout: attempt.timeout,
        maxBuffer: 1024 * 1024
      });

      const stats = await fs.promises.stat(outputPath);

      if (stats.size === 0) {
        throw new Error('El archivo convertido está vacío.');
      }

      // Se comprueba que el resultado sí sea reproducible (duración, sin fragmentos, índice al inicio)
      if (!(await validateOutput(outputPath))) {
        throw new Error('El archivo convertido no pasó la validación.');
      }

      return { filePath: outputPath, size: stats.size, mode: attempt.mode };
    } catch (error) {
      lastError = error;
      console.warn(`[YT-MP4] ${attempt.mode} falló:`, error.message);
      await fs.promises.rm(outputPath, { force: true }).catch(() => {});
    }
  }

  throw lastError || new Error('No se pudo convertir el video.');
}

// ---------- descarga ----------

// Acepta tanto streams de Node (node-fetch) como ReadableStream web (fetch nativo)
function toNodeStream(body) {
  if (!body) return null;

  // node-fetch: ya es un stream de Node (PassThrough, Readable...)
  if (typeof body.pipe === 'function') return body;

  // fetch nativo: ReadableStream web
  if (typeof body.getReader === 'function') return Readable.fromWeb(body);

  // Cualquier otro iterable asíncrono
  if (typeof body[Symbol.asyncIterator] === 'function') return Readable.from(body);

  return null;
}

async function downloadToFile(url, filePath, apiKey) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    Accept: '*/*'
  };

  // Los enlaces de la propia API piden la key
  if (isApiUrl(url)) headers.apikey = apiKey;

  const response = await fetchWithTimeout(
    url,
    { headers, redirect: 'follow' },
    DOWNLOAD_TIMEOUT
  );

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}.`);
  }

  // Si llega HTML o JSON es una página de error, no el archivo
  const type = String(response.headers.get('content-type') || '');

  if (/text\/html|application\/json/i.test(type)) {
    throw new Error(
      `El enlace no devolvió un archivo (${type.split(';')[0]}).`
    );
  }

  const expected = Number(response.headers.get('content-length') || 0);

  if (expected > MAX_SIZE_BYTES) {
    throw new Error(`Supera ${MAX_SIZE_MB} MB.`);
  }

  const source = toNodeStream(response.body);

  if (!source) {
    throw new Error('Descarga vacía.');
  }

  let downloaded = 0;

  // Cuenta los bytes y corta si se pasa del límite
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      downloaded += chunk.length;

      if (downloaded > MAX_SIZE_BYTES) {
        return callback(new Error(`Supera ${MAX_SIZE_MB} MB.`));
      }

      callback(null, chunk);
    }
  });

  // Streams con backpressure: más rápido y sin esperar cada chunk
  await pipeline(
    source,
    counter,
    fs.createWriteStream(filePath, { highWaterMark: 1024 * 1024 })
  );

  if (downloaded === 0) {
    throw new Error('Descarga vacía.');
  }

  // Si la conexión se corta a media descarga el archivo queda incompleto
  if (expected && downloaded !== expected) {
    throw new Error(`Descarga incompleta (${downloaded} de ${expected} bytes).`);
  }

  return downloaded;
}

// La API da varios enlaces para el mismo archivo: se prueba uno a uno
async function downloadMedia(urls, filePath, apiKey) {
  const backup = `${filePath}.alt`;
  let lastError;

  for (const url of urls) {
    try {
      const size = await downloadToFile(url, filePath, apiKey);

      if (isMp4(filePath)) {
        return { size, isMp4: true };
      }

      // Se descargó bien pero no es MP4: se guarda por si ningún otro enlace sirve
      lastError = new Error('El enlace no devolvió un MP4.');
      await fs.promises.rm(backup, { force: true });
      await fs.promises.rename(filePath, backup);
    } catch (error) {
      lastError = error;
      await fs.promises.rm(filePath, { force: true }).catch(() => {});
    }
  }

  if (fs.existsSync(backup)) {
    await fs.promises.rename(backup, filePath);
    const stats = await fs.promises.stat(filePath);
    return { size: stats.size, isMp4: false };
  }

  throw lastError || new Error('Sin enlaces de descarga.');
}

// POST /youtube/resolve: devuelve los enlaces cuando el archivo está listo
async function resolveVideo(api, youtubeUrl) {
  const response = await fetchWithTimeout(
    API_RESOLVE,
    {
      method: 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Accept: 'application/json, */*',
        'Content-Type': 'application/json',
        apikey: api.key
      },
      body: JSON.stringify({
        url: youtubeUrl,
        type: 'video',
        quality: QUALITY
      })
    },
    RESOLVE_TIMEOUT
  );

  let data = null;

  try {
    data = await response.json();
  } catch {
    throw new Error(`Respuesta no JSON del servidor (HTTP ${response.status}).`);
  }

  const ok =
    data?.status === true ||
    data?.status === 'true' ||
    data?.ok === true ||
    data?.success === true;

  if (!ok) {
    throw new Error(data?.message || data?.error || `HTTP ${response.status}.`);
  }

  const result = data.result || data.data || data;
  const candidates = mediaCandidates(result);

  if (!candidates.length) {
    console.warn(
      `[YT-MP4] Respuesta de ${api.name} sin enlace:`,
      JSON.stringify(data).slice(0, 1500)
    );

    throw new Error('La API no devolvió enlace de descarga.');
  }

  return { result, candidates };
}

async function downloadFromApi(api, youtubeUrl, tempDir) {
  const filePath = path.join(tempDir, `video-${api.name}.mp4`);

  const { result, candidates } = await resolveVideo(api, youtubeUrl);
  const media = await downloadMedia(candidates, filePath, api.key);

  return {
    apiName: api.name,
    filePath,
    size: media.size,
    isMp4: media.isMp4,
    title: result.title,
    thumbnail: result.thumbnail || result.cover
  };
}

// Prueba las APIs en orden: si una falla, pasa a la siguiente
async function getVideoFromApis(youtubeUrl, tempDir) {
  const errors = [];

  for (const api of APIS) {
    try {
      console.log(`[YT-MP4] Probando ${api.name} (${QUALITY}p)...`);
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

    // La API puede tardar un poco en preparar el archivo
    await m.reply('⏳ Preparando el video, puede tardar un momento...')
      .catch(() => {});

    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'mp4-')
    );

    // 1) Descarga desde la API
    const tDownload = Date.now();
    const result = await getVideoFromApis(url, tempDir);
    const downloadTime = secondsSince(tDownload);

    // 2) Se deja el archivo compatible con WhatsApp (H.264 + AAC, MP4 normal, índice al inicio)
    let videoPath = result.filePath;
    let videoSize = result.size;
    let videoOk = false;
    let qualityLabel = `${QUALITY}p`;

    const tConvert = Date.now();

    try {
      const converted = await makeCompatible(
        result.filePath,
        path.join(tempDir, 'final.mp4')
      );

      videoPath = converted.filePath;
      videoSize = converted.size;
      videoOk = true;

      // Si se recodificó, el video quedó como máximo a MAX_HEIGHT
      if (converted.mode === 'recode') {
        qualityLabel = `${Math.min(MAX_HEIGHT, Number(QUALITY))}p`;
      }

      console.log(
        `[YT-MP4] Video listo (${converted.mode}, ${(videoSize / 1024 / 1024).toFixed(1)} MB).`
      );
    } catch (error) {
      // Sin ffmpeg o con error: se envía el original como documento
      console.warn('[YT-MP4] No se pudo convertir, se envía el original:', error.message);
    }

    const convertTime = secondsSince(tConvert);

    const title =
      cleanTitle(result.title || searchData?.title) || 'Video';

    const channel = searchData?.author?.name || 'Canal de YouTube';

    const caption =
      `───「 *𝖸𝗈𝗎𝖳𝗎𝖻𝖾 𝖵𝗂𝖽𝖾𝗈* 」───\n\n` +
      `◈ *${title}*\n\n` +
      (searchData?.timestamp
        ? `↳ ✨ *𝖣𝗎𝗋𝖺𝖼𝗂𝗈́𝗇:* ${searchData.timestamp}\n`
        : '') +
      `↳ 👤 *𝖢𝖺𝗇𝖺𝗅:* ${channel}\n` +
      `↳ 🎞️ *𝖢𝖺𝗅𝗂𝖽𝖺𝖽:* ${qualityLabel}\n` +
      `↳ 🔗 *𝖤𝗇𝗅𝖺𝖼𝖾:* ${url}\n\n` +
      `⚡ 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇 𝖡ot`;

    const safeTitle = String(title)
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .trim()
      .slice(0, 150) || 'Video';

    // Documento si se pidió así, si no se pudo dejar compatible o si pesa mucho
    const asDocument =
      SEND_AS_DOCUMENT ||
      !videoOk ||
      videoSize > DOCUMENT_THRESHOLD_BYTES;

    // 3) Envío a WhatsApp
    const tSend = Date.now();

    await conn.sendMessage(
      m.chat,
      {
        [asDocument ? 'document' : 'video']: { url: videoPath },
        mimetype: 'video/mp4',
        fileName: `${safeTitle}.mp4`,
        caption
      },
      { quoted: m }
    );

    console.log(
      `[YT-MP4] Tiempos → descarga: ${downloadTime}s | conversión: ${convertTime}s | envío: ${secondsSince(tSend)}s`
    );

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
