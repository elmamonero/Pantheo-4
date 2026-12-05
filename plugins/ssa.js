// plugins/ssa.js — Sticker con audio (estático o animado) · Pantheon Bot
// Comandos: .ssa / .ss
//
//  • Video  → sticker animado con el audio del propio video.
//  • Imagen / sticker → abre una sesión de 60 s; manda o responde un
//    audio / nota de voz / video y el bot lo pega al sticker.
//  • Imagen con .ss respondiendo a un audio → se une directo.
//
// Nombre del paquete: "Pantheon Bot".  Autor: lo que escribas después del comando.
//   .ss Fabi        → paquete "Pantheon Bot" · autor "Fabi"
//   .ss             → solo "Pantheon Bot" (sin autor)
//
// Lienzo para videos verticales / no cuadrados (banderas opcionales):
//   .ss -c   → recortar para llenar todo el cuadro (por defecto)
//   .ss -b   → fondo borroso del mismo video
//   .ss -n   → normal (bordes transparentes)
//   Se pueden combinar:  .ss -c Fabi
//
// Requiere: ffmpeg instalado y el paquete node-webpmux.
import fs from 'fs'
import os from 'os'
import path from 'path'
import Crypto from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import webp from 'node-webpmux'

const execFileAsync = promisify(execFile)

// Duración máxima (segundos) del sticker y del audio. Si el video dura más,
// solo se toma esta parte. Bájalo (p. ej. 30) para que todo sea más rápido.
const MAX_DURATION = 60
const SESSION_SECONDS = 60
const MAX_STICKER_BYTES = 900 * 1024

// Nombre que sale en el sticker como "paquete"
const PACK_NAME = 'Pantheon Bot'
const MAX_AUTHOR_LENGTH = 40

// Lienzo por defecto para videos: 'crop' (recortar y llenar) | 'blur' (fondo borroso) | 'fit' (transparente)
const DEFAULT_CANVAS = 'crop'

// Nivel de compresión de libwebp (0 = más rápido y más pesado, 6 = más lento y más liviano)
const WEBP_COMPRESSION_LEVEL = 2

// "chat:remitente" → { stickerBuffer, isAnimated, visualSeconds, expiresAt, processing, timer }
const sessions = new Map()

// ================= Baileys =================
let baileysMod = null
async function getBaileys() {
  if (baileysMod) return baileysMod
  for (const name of ['@whiskeysockets/baileys', 'baileys', '@adiwajshing/baileys', 'ultra-baileys']) {
    try {
      const mod = await import(name)
      baileysMod = mod.default && mod.default.proto ? mod.default : mod
      if (baileysMod.prepareWAMessageMedia) return baileysMod
    } catch {}
  }
  throw new Error('No se encontró la librería Baileys.')
}

// ================= Archivos temporales =================
// Cada trabajo usa su propia carpeta en el tmp del sistema (NO en ./tmp del bot),
// porque la limpieza automática de ./tmp borraba los archivos a mitad de la conversión.
async function withWorkDir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssa-'))
  try {
    return await fn(dir)
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ¿El error es porque un archivo desapareció?
function isVanished(err) {
  return err?.code === 'ENOENT' || /No such file or directory/i.test(String(err?.stderr || err?.message || ''))
}

// Si un archivo desaparece a mitad del trabajo, se repite todo con una carpeta nueva
async function withRetry(fn, tries = 3) {
  let lastError
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      if (!isVanished(err) || i === tries - 1) throw err
      console.warn(`[ssa] Un archivo temporal desapareció, reintentando (${i + 1}/${tries - 1})...`)
    }
  }
  throw lastError
}

// ================= Helpers =================
const randomFileName = (ext) => `${Crypto.randomBytes(6).readUIntLE(0, 6).toString(36)}.${ext}`
const secondsSince = (start) => ((Date.now() - start) / 1000).toFixed(1)

// Detecta qué es un mensaje (m o m.quoted) en el formato de tu bot
function detect(obj) {
  if (!obj) return null
  const node = obj.msg || obj
  const mime = String(node.mimetype || obj.mimetype || obj.mediaType || '').toLowerCase()
  const mtype = String(obj.mtype || '')
  const seconds = Number(node.seconds || 0)
  if (mtype === 'stickerMessage' || mime === 'image/webp') return { kind: 'webp', obj, seconds: 0 }
  if (mime.startsWith('image/') || mtype === 'imageMessage') return { kind: 'image', obj, seconds: 0 }
  if (mime.startsWith('video/') || mtype === 'videoMessage') return { kind: 'video', obj, seconds }
  if (mime.startsWith('audio/') || mtype === 'audioMessage') return { kind: 'audio', obj, seconds }
  return null
}
const isVisual = (i) => i && ['image', 'video', 'webp'].includes(i.kind)
const isAudioish = (i) => i && (i.kind === 'audio' || i.kind === 'video')

async function download(info) {
  const buf = await info.obj.download?.()
  if (!buf || !buf.length) throw new Error('No se pudo descargar el archivo.')
  return buf
}

function audioExt(info) {
  if (info.kind === 'video') return 'mp4'
  const mime = String((info.obj.msg || info.obj).mimetype || '')
  if (/ogg|opus/i.test(mime)) return 'ogg'
  if (/mp4|m4a|aac/i.test(mime)) return 'm4a'
  if (/wav/i.test(mime)) return 'wav'
  return 'mp3'
}

const react = (conn, m, text) =>
  conn.sendMessage(m.chat, { react: { text, key: m.key } }).catch(() => {})

const sessionKey = (m) => `${m.chat}:${String(m.sender).split(':')[0].split('@')[0]}`

function clearSession(key) {
  const s = sessions.get(key)
  if (s?.timer) clearTimeout(s.timer)
  sessions.delete(key)
}

// ================= Argumentos: autor + lienzo =================
// ".ss -c Fabi" → { canvas: 'crop', author: 'Fabi' }
function parseArgs(text, m) {
  let canvas = DEFAULT_CANVAS
  const words = []
  for (const w of String(text || '').trim().split(/\s+/).filter(Boolean)) {
    const lw = w.toLowerCase()
    if (lw === '-b' || lw === '-blur') canvas = 'blur'
    else if (lw === '-c' || lw === '-crop') canvas = 'crop'
    else if (lw === '-n' || lw === '-normal') canvas = 'fit'
    else words.push(w)
  }
  const typed = words.join(' ').slice(0, MAX_AUTHOR_LENGTH)
  // Sin nombre escrito → autor vacío (solo se ve "Pantheon Bot")
  const author = typed
  return { canvas, author, rest: words.join(' ') }
}

// ================= Sticker (webp + exif) =================
async function addExif(webpBuffer, meta = {}) {
  const json = {
    'sticker-pack-id': 'pantheon-bot',
    'sticker-pack-name': String(meta.packname ?? PACK_NAME),
    'sticker-pack-publisher': String(meta.author ?? ''),
    emojis: ['🔊']
  }
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ])
  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8')
  const exif = Buffer.concat([exifAttr, jsonBuff])
  exif.writeUIntLE(jsonBuff.length, 14, 4)
  const img = new webp.Image()
  await img.load(webpBuffer)
  img.exif = exif
  return await img.save(null)
}

function isWebpAnimated(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false
  if (buf.toString('ascii', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0) return true
  return buf.includes(Buffer.from('ANMF'))
}

// ---- Lienzos 512x512 ----
// fit  : el video entero, con bordes transparentes (como antes)
const VF_FIT = 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1'
// crop : llena todo el cuadro recortando lo que sobra
const VF_CROP = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1'
// blur : el video entero al centro sobre un fondo borroso del mismo video
const VF_BLUR =
  'split=2[bg][fg];' +
  '[bg]scale=512:512:force_original_aspect_ratio=increase,crop=512:512,boxblur=12:3[b];' +
  '[fg]scale=512:512:force_original_aspect_ratio=decrease[f];' +
  '[b][f]overlay=(W-w)/2:(H-h)/2,format=rgba,setsar=1'

const canvasFilter = (mode) => (mode === 'crop' ? VF_CROP : mode === 'fit' ? VF_FIT : VF_BLUR)

async function imageToWebp(media) {
  return withRetry(() => withWorkDir(async (dir) => {
    const tmpIn = path.join(dir, randomFileName('jpg'))
    const tmpOut = path.join(dir, randomFileName('webp'))
    await fs.promises.writeFile(tmpIn, media)
    await execFileAsync('ffmpeg', [
      '-y', '-i', tmpIn, '-vf', VF_FIT,
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', '80',
      '-frames:v', '1', '-an', tmpOut
    ])
    return await fs.promises.readFile(tmpOut)
  }))
}

// Perfiles [fps, calidad] de mejor a peor. Cuanto más largo el video, más abajo se empieza,
// para no gastar intentos que seguro pesarían más de MAX_STICKER_BYTES.
function perfilesPara(seconds) {
  if (seconds <= 5) return [[20, 50], [20, 38], [15, 32], [15, 24], [12, 18], [10, 12]]
  if (seconds <= 10) return [[20, 40], [15, 32], [15, 24], [12, 18], [10, 12], [8, 8]]
  if (seconds <= 25) return [[12, 28], [12, 20], [10, 14], [8, 10], [6, 6]]
  return [[10, 16], [8, 10], [6, 7], [5, 5], [4, 4]]
}

async function videoToWebp(media, seconds = MAX_DURATION, canvas = DEFAULT_CANVAS) {
  return withRetry(() => withWorkDir(async (dir) => {
    const tmpIn = path.join(dir, randomFileName('mp4'))
    const tmpOut = path.join(dir, randomFileName('webp'))
    await fs.promises.writeFile(tmpIn, media)

    // Lienzo siempre 512x512 (si no, WhatsApp lo muestra mal).
    const perfiles = perfilesPara(seconds)
    const vfCanvas = canvasFilter(canvas)
    let out = null
    let i = 0

    while (i < perfiles.length) {
      const [fps, q] = perfiles[i]

      // -t antes de -i: ffmpeg solo lee y decodifica la parte permitida del video
      await execFileAsync('ffmpeg', [
        '-y', '-t', String(seconds), '-i', tmpIn,
        '-vf', `fps=${fps},${vfCanvas}`,
        '-c:v', 'libwebp', '-lossless', '0',
        '-compression_level', String(WEBP_COMPRESSION_LEVEL),
        '-q:v', String(q), '-loop', '0', '-preset', 'default',
        '-an', '-fps_mode', 'passthrough', tmpOut
      ], { maxBuffer: 1024 * 1024 * 20 })

      out = await fs.promises.readFile(tmpOut)
      if (out.length <= MAX_STICKER_BYTES) break

      // Si se pasó por mucho, se salta un perfil extra para ahorrar un intento
      i += out.length > MAX_STICKER_BYTES * 2 ? 2 : 1
    }

    return out
  }))
}

async function buildSticker(buffer, kind, seconds, meta, canvas) {
  let raw = buffer
  if (kind === 'video') raw = await videoToWebp(buffer, seconds, canvas)
  else if (kind === 'image') raw = await imageToWebp(buffer)
  return await addExif(raw, meta)
}

async function videoSeconds(buffer, fallback = 0) {
  try {
    return await withWorkDir(async (dir) => {
      const tmpIn = path.join(dir, randomFileName('mp4'))
      await fs.promises.writeFile(tmpIn, buffer)
      const r = await execFileAsync('ffmpeg', ['-hide_banner', '-i', tmpIn]).catch((e) => e)
      const mt = String(r?.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      const sec = mt ? Number(mt[1]) * 3600 + Number(mt[2]) * 60 + Number(mt[3]) : 0
      return sec > 0 ? sec : fallback
    })
  } catch {
    return fallback
  }
}

// ================= Audio → OGG/Opus =================
function parseFfmpegDuration(stderr) {
  const all = [...String(stderr || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
  if (!all.length) return 0
  const l = all[all.length - 1]
  const sec = Number(l[1]) * 3600 + Number(l[2]) * 60 + Number(l[3])
  return Number.isFinite(sec) ? sec : 0
}

async function toOggOpus(buffer, ext, maxSeconds) {
  return withRetry(() => withWorkDir(async (dir) => {
    const tmpIn = path.join(dir, randomFileName(ext))
    const tmpOut = path.join(dir, randomFileName('ogg'))
    await fs.promises.writeFile(tmpIn, buffer)

    let stderr = ''
    try {
      // -t antes de -i: solo se procesa la parte permitida del audio
      ({ stderr } = await execFileAsync('ffmpeg', [
        '-y', '-t', String(maxSeconds), '-i', tmpIn, '-vn', '-map', '0:a:0',
        '-af', 'aresample=48000:async=1:first_pts=0',
        '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'on',
        '-compression_level', '5', '-ac', '1', '-ar', '48000',
        '-application', 'audio', '-avoid_negative_ts', 'make_zero',
        '-f', 'ogg', tmpOut
      ], { maxBuffer: 1024 * 1024 * 20 }))
    } catch (err) {
      // Solo se dice "sin audio" cuando ffmpeg realmente no encuentra una pista de audio
      const info = String(err?.stderr || err?.message || '')
      if (/matches no streams|does not contain any stream|Output file does not contain/i.test(info)) {
        throw new Error('NO_AUDIO')
      }
      throw err
    }

    const ogg = await fs.promises.readFile(tmpOut)
    if (!ogg || ogg.length < 200) throw new Error('NO_AUDIO')
    return { ogg, realSeconds: parseFfmpegDuration(stderr) }
  }))
}

async function buildAudioMessage(conn, buffer, ext, fallbackSeconds = 0, maxSeconds = MAX_DURATION) {
  const t = Date.now()
  const { prepareWAMessageMedia } = await getBaileys()
  const limit = Math.max(1, Math.min(MAX_DURATION, Math.round(maxSeconds) || MAX_DURATION))
  const { ogg, realSeconds } = await toOggOpus(buffer, ext, limit)

  const { audioMessage } = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: false },
    { upload: conn.waUploadToServer }
  )
  if (!audioMessage) throw new Error('WhatsApp no aceptó la subida del audio.')

  const sec = realSeconds > 0 ? realSeconds : fallbackSeconds > 0 ? fallbackSeconds : 5
  audioMessage.seconds = Math.max(1, Math.min(limit, Math.round(sec)))
  audioMessage.ptt = false
  audioMessage.mimetype = 'audio/ogg; codecs=opus'

  console.log(`[ssa] Audio listo y subido en ${secondsSince(t)}s`)
  return audioMessage
}

// ================= Parche de proto =================
// stickerMessage.audioMessage (campo 26) y Message.audioStickerMessage (campo 134)
function patchProto(p) {
  const M = p?.Message
  if (!M || M.__audioStickerPatched) return
  if (!M.StickerMessage || !M.AudioMessage || !M.FutureProofMessage) return

  // Si la librería ya trae los dos campos (p. ej. ultra-baileys 7.0.1), NO se parchea:
  // parchear encima escribiría los campos dos veces y el sticker llegaría dañado.
  if ('audioMessage' in M.StickerMessage.prototype && 'audioStickerMessage' in M.prototype) {
    M.__audioStickerPatched = true
    return
  }

  const prevStickerEncode = M.StickerMessage.encode
  M.StickerMessage.encode = function (message, writer) {
    const w = prevStickerEncode.call(this, message, writer)
    if (message?.audioMessage != null) {
      M.AudioMessage.encode(message.audioMessage, w.uint32(210).fork()).ldelim()
    }
    return w
  }

  const prevMsgEncode = M.encode
  M.encode = function (message, writer) {
    const w = prevMsgEncode.call(this, message, writer)
    if (message?.audioStickerMessage != null) {
      M.FutureProofMessage.encode(message.audioStickerMessage, w.uint32(1074).fork()).ldelim()
    }
    return w
  }
  M.__audioStickerPatched = true
}

async function ensurePatched() {
  const mod = await getBaileys()
  patchProto(mod?.proto)
  if (mod?.default?.proto && mod.default.proto !== mod.proto) patchProto(mod.default.proto)
}

function firstFrameLength(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF') return null
  let offset = 12
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    offset += 8 + size + (size % 2)
    if (fourcc === 'ANMF') return offset
  }
  return null
}

// Sube el sticker a WhatsApp (se puede hacer mientras el audio aún se procesa)
async function prepareStickerMessage(conn, stickerBuffer, isAnimated) {
  const { prepareWAMessageMedia } = await getBaileys()

  const prepared = await prepareWAMessageMedia({ sticker: stickerBuffer }, { upload: conn.waUploadToServer })
  const sticker = prepared?.stickerMessage
  if (!sticker) throw new Error('WhatsApp no aceptó la subida del sticker.')

  sticker.isAnimated = Boolean(isAnimated)
  sticker.width = 512
  sticker.height = 512
  const frame = isAnimated ? firstFrameLength(stickerBuffer) : null
  if (frame) sticker.firstFrameLength = frame

  return sticker
}

async function sendAudioSticker(conn, m, stickerBuffer, isAnimated, audioMessage, preparedSticker = null) {
  await ensurePatched()
  const { generateMessageIDV2, generateMessageID } = await getBaileys()

  const sticker = preparedSticker || await prepareStickerMessage(conn, stickerBuffer, isAnimated)

  if (m.key?.id && m.message) {
    sticker.contextInfo = {
      stanzaId: m.key.id,
      participant: m.key.participant || m.key.remoteJid || undefined,
      quotedMessage: m.message
    }
  }

  sticker.audioMessage = { ...audioMessage, mimetype: 'audio/ogg; codecs=opus', ptt: false }

  const payload = {
    audioStickerMessage: { message: { stickerMessage: sticker } },
    messageContextInfo: { messageSecret: Crypto.randomBytes(32) }
  }

  const messageId = typeof generateMessageIDV2 === 'function'
    ? generateMessageIDV2(conn.user?.id)
    : typeof generateMessageID === 'function' ? generateMessageID() : undefined

  // type "text": sin esto, con ultra-baileys 7.0.1 el sticker salía como "media",
  // WhatsApp lo aceptaba (✅) pero no se mostraba en el chat.
  await conn.relayMessage(m.chat, payload, {
    ...(messageId ? { messageId } : {}),
    additionalAttributes: { type: 'text' }
  })
}

// ================= Sesiones =================
function startSession(conn, m, stickerBuffer, isAnimated, pref, command, visualSeconds = MAX_DURATION) {
  const key = sessionKey(m)
  clearSession(key)

  const timer = setTimeout(() => {
    if (!sessions.has(key)) return
    sessions.delete(key)
    m.reply(`⏰ *Se acabó el tiempo del sticker con audio.*\n\nPasaron ${SESSION_SECONDS} segundos sin recibir audio. Vuelve a usar *${pref}${command}* si quieres intentarlo otra vez.`).catch(() => {})
  }, SESSION_SECONDS * 1000)

  sessions.set(key, {
    stickerBuffer,
    isAnimated,
    visualSeconds,
    expiresAt: Date.now() + SESSION_SECONDS * 1000,
    processing: false,
    timer
  })

  return m.reply(
    `🔊 *STICKER CON AUDIO*\n\n` +
    `✅ Ya guardé tu sticker (${isAnimated ? 'animado' : 'estático'}).\n` +
    `⏳ Tienes *${SESSION_SECONDS} segundos* para:\n\n` +
    `1️⃣ Mandar un *audio, nota de voz o video* aquí, o\n` +
    `2️⃣ Responder a un audio con *${pref}${command}*\n\n` +
    `🎧 Máximo *${MAX_DURATION} segundos* de audio.\n` +
    `❌ Para cancelar: *${pref}${command} cancelar*`
  )
}

async function consumeSession(conn, m, session, audioInfo) {
  const key = sessionKey(m)
  session.processing = true
  await react(conn, m, '🛠️')
  try {
    const t = Date.now()

    // El sticker se sube mientras el audio se convierte
    const stickerP = prepareStickerMessage(conn, session.stickerBuffer, session.isAnimated).catch(() => null)
    const buf = await download(audioInfo)
    const audioMessage = await buildAudioMessage(conn, buf, audioExt(audioInfo), audioInfo.seconds, session.visualSeconds)

    await sendAudioSticker(conn, m, session.stickerBuffer, session.isAnimated, audioMessage, await stickerP)
    console.log(`[ssa] Sticker enviado (sesión) en ${secondsSince(t)}s`)

    clearSession(key)
    await react(conn, m, '✅')
  } catch (err) {
    session.processing = false
    console.error('[ssa] Error uniendo audio:', err)
    await react(conn, m, '❌')
    await m.reply(
      err?.message === 'NO_AUDIO'
        ? '❌ *Ese archivo no tiene audio.* Manda otro audio o nota de voz.'
        : '❌ *Hubo un error al ponerle el audio al sticker.*'
    )
  }
}

// ================= Comando =================
let handler = async (m, { conn, text, usedPrefix, command }) => {
  const pref = usedPrefix || '.'
  command = command || 'ssa'

  const own = detect(m)
  const quot = m.quoted ? detect(m.quoted) : null

  const key = sessionKey(m)
  const session = sessions.get(key)
  const { canvas, author, rest } = parseArgs(text, m)
  const arg = rest.toLowerCase()

  // Cancelar
  if (/^(cancelar|cancel|stop)$/.test(arg)) {
    if (!session) return m.reply('⚠️ *No tienes ningún sticker con audio pendiente.*')
    clearSession(key)
    await react(conn, m, '✅')
    return m.reply('✅ *Sticker con audio cancelado.*')
  }

  // Hay sesión y responde a un audio/video → unir
  if (session && !session.processing && !isVisual(own) && isAudioish(quot)) {
    return consumeSession(conn, m, session, quot)
  }

  const visual = isVisual(own) ? own : isVisual(quot) ? quot : null

  if (!visual) {
    if (session) {
      const left = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000))
      return m.reply(
        `⏳ *Tu sticker sigue esperando audio (${left}s).*\n\n` +
        `Manda un audio / nota de voz o responde a uno con *${pref}${command}*.\n` +
        `❌ Para cancelar: *${pref}${command} cancelar*`
      )
    }
    if (quot?.kind === 'audio') {
      return m.reply(
        `⚠️ *Primero necesito la imagen.*\n\n` +
        `Responde a una *imagen, sticker o video* con *${pref}${command}* y luego mándame el audio.`
      )
    }
    return m.reply(
      `🧩 *Responde a una imagen, sticker o video para crear un sticker con audio.*\n\n` +
      `✳️ *Con video:* responde al video con *${pref}${command}* y sale el sticker animado con su sonido.\n\n` +
      `✳️ *Con imagen o sticker:* responde con *${pref}${command}* y después manda (o responde) el audio / nota de voz.\n\n` +
      `✍️ *Autor:* escribe el nombre después del comando, ej. *${pref}${command} Fabi*\n\n` +
      `🖼️ *Lienzo del video:* *-c* recortar y llenar (por defecto) · *-b* fondo borroso · *-n* normal\n\n` +
      `🎧 Máximo *${MAX_DURATION} segundos* de audio.`
    )
  }

  try {
    await react(conn, m, '🛠️')
    const t0 = Date.now()

    const visualBuf = await download(visual)
    const meta = { packname: PACK_NAME, author }

    // Duración real del video (si el mensaje ya la trae, no se lanza otro ffmpeg)
    let realSeconds = 0
    if (visual.kind === 'video') {
      const known = Number(visual.seconds) || 0
      realSeconds = known > 0 ? known : await videoSeconds(visualBuf, MAX_DURATION)
    }

    // Si el video es más largo de lo permitido, solo se toma la parte permitida
    const visualSeconds = visual.kind === 'video'
      ? Math.max(1, Math.min(MAX_DURATION, Math.round(realSeconds)))
      : MAX_DURATION

    if (visual.kind === 'video' && realSeconds > MAX_DURATION + 0.5) {
      m.reply(`✂️ *El video dura ${Math.round(realSeconds)} s.* Solo usaré los primeros *${MAX_DURATION} s* (el máximo permitido).`).catch(() => {})
    }

    // 1) Sticker (conversión + sube a WhatsApp) en paralelo con el audio
    const makeSticker = async () => {
      const t = Date.now()
      const buf = await buildSticker(visualBuf, visual.kind, visualSeconds, meta, canvas)
      const isAnimated = visual.kind === 'video' || isWebpAnimated(buf)
      console.log(`[ssa] Sticker convertido en ${secondsSince(t)}s (${(buf.length / 1024).toFixed(0)} KB, lienzo ${canvas})`)
      return { buf, isAnimated }
    }

    const stickerP = makeSticker()
    const preparedP = stickerP
      .then((s) => prepareStickerMessage(conn, s.buf, s.isAnimated))
      .catch(() => null)

    // 2) Audio: el del propio video, o el del mensaje al que se responde
    const usesQuotedAudio = visual === own && quot?.kind === 'audio'

    let audioP = null
    if (usesQuotedAudio) {
      audioP = download(quot).then((audioBuf) =>
        buildAudioMessage(conn, audioBuf, audioExt(quot), quot.seconds, visualSeconds)
      )
    } else if (visual.kind === 'video') {
      audioP = buildAudioMessage(conn, visualBuf, 'mp4', visual.seconds, visualSeconds)
    }

    if (audioP) {
      audioP = audioP.then(
        (audioMessage) => ({ audioMessage }),
        (error) => ({ error })
      )
    }

    const sticker = await stickerP

    // Imagen / sticker sin audio → esperar audio
    if (!audioP) {
      await react(conn, m, '🎧')
      return startSession(conn, m, sticker.buf, sticker.isAnimated, pref, command)
    }

    const audio = await audioP

    if (audio.error) {
      // Video sin audio → se guarda el sticker y se espera un audio
      if (audio.error?.message === 'NO_AUDIO' && visual.kind === 'video' && !usesQuotedAudio) {
        await react(conn, m, '🎧')
        return startSession(conn, m, sticker.buf, true, pref, command, visualSeconds)
      }
      throw audio.error
    }

    const tSend = Date.now()
    await sendAudioSticker(conn, m, sticker.buf, sticker.isAnimated, audio.audioMessage, await preparedP)

    console.log(`[ssa] Tiempos → total: ${secondsSince(t0)}s | envío final: ${secondsSince(tSend)}s`)

    clearSession(key)
    return react(conn, m, '✅')
  } catch (err) {
    console.error('[ssa] Error:', err)
    await m.reply('❌ *Hubo un error al crear el sticker con audio.*')
    await react(conn, m, '❌')
  }
}

// Escucha audios/videos mandados sin comando mientras hay sesión abierta
handler.before = async function (m, { conn }) {
  try {
    if (!sessions.size || !m || m.isBaileys || m.fromMe) return false
    const key = sessionKey(m)
    const session = sessions.get(key)
    if (!session || session.processing) return false
    if (Date.now() > session.expiresAt) { clearSession(key); return false }

    // Si escribió un comando, lo maneja el handler
    const txt = String(m.text || '')
    if (txt && /^[.#!\/\\]/.test(txt)) return false

    const info = detect(m)
    if (!isAudioish(info)) return false

    await consumeSession(conn, m, session, info)
    return false
  } catch (e) {
    console.error('[ssa] Error en before:', e)
    return false
  }
}

handler.help = ['ssa', 'ss']
handler.tags = ['sticker']
handler.command = ['ssa', 'ss']

export default handler
