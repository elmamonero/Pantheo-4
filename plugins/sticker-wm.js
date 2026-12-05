// plugins/take.js — .take / .wm  (cambiar nombre y autor de un sticker)
// Uso: responde a un sticker con  .take paquete|autor
//
// • Sticker normal        → se reenvía con el nuevo paquete y autor.
// • Sticker CON AUDIO     → se reenvía con el nuevo paquete y autor CONSERVANDO el audio.
// • .take debug           → (respondiendo al sticker) muestra cómo le llega el mensaje al bot.
import Crypto from 'crypto'
import { addExif } from '../lib/sticker.js'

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

// ================= Búsqueda del sticker con audio =================
// Claves que NO se recorren (objetos enormes o con ciclos)
const SKIP_KEYS = new Set(['conn', 'sock', 'ev', 'ws', 'store', 'sender', 'jpegThumbnail', 'pushName'])

const isBytes = (o) => Buffer.isBuffer(o) || o instanceof Uint8Array

// ¿Este objeto es un stickerMessage que trae audioMessage adentro?
function isAudioStickerNode(o) {
  if (!o || typeof o !== 'object' || isBytes(o)) return false
  const a = o.audioMessage
  if (!a || typeof a !== 'object') return false
  if (!/webp/i.test(String(o.mimetype || ''))) return false
  return Boolean(a.mediaKey || a.directPath || a.url)
}

// Busca de forma recursiva, sin importar cómo lo haya envuelto el bot o la librería
function findDeep(obj, depth = 0, seen = new WeakSet()) {
  if (!obj || typeof obj !== 'object' || isBytes(obj) || depth > 9) return null
  if (seen.has(obj)) return null
  seen.add(obj)
  if (isAudioStickerNode(obj)) return obj
  for (const k of Object.keys(obj)) {
    if (SKIP_KEYS.has(k)) continue
    let v
    try { v = obj[k] } catch { continue }
    if (!v || typeof v !== 'object') continue
    const r = findDeep(v, depth + 1, seen)
    if (r) return r
  }
  return null
}

// Mensajes crudos donde puede estar el sticker citado
function quotedRoots(m) {
  const q = m.quoted
  const roots = [q?.msg, q?.fakeObj?.message, q?.message, q?.fakeObj, m.msg?.contextInfo?.quotedMessage]
  const body = m.message || {}
  for (const v of Object.values(body)) {
    if (v && typeof v === 'object' && v.contextInfo?.quotedMessage) roots.push(v.contextInfo.quotedMessage)
  }
  return roots.filter(Boolean)
}

function quotedId(m) {
  return m.quoted?.id || m.quoted?.key?.id || m.quoted?.fakeObj?.key?.id || m.msg?.contextInfo?.stanzaId || null
}

// Si el mensaje citado vino sin el audio, se busca el mensaje original guardado por el bot
async function loadOriginal(conn, m) {
  const id = quotedId(m)
  if (!id) return null
  const tries = [
    () => conn.loadMessage?.(m.chat, id),
    () => conn.loadMessage?.(id),
    () => global.store?.loadMessage?.(m.chat, id),
    () => conn.store?.loadMessage?.(m.chat, id),
    () => global.store?.messages?.[m.chat]?.get?.(id),
    () => conn.chats?.[m.chat]?.messages?.[id]
  ]
  for (const t of tries) {
    try {
      const r = await t()
      if (r) return r
    } catch {}
  }
  return null
}

async function findAudioSticker(conn, m) {
  for (const root of quotedRoots(m)) {
    const node = findDeep(root)
    if (node) return node
  }
  const original = await loadOriginal(conn, m)
  if (original) {
    const node = findDeep(original)
    if (node) return node
  }
  return null
}

async function downloadSticker(m, node) {
  try {
    const { downloadContentFromMessage } = await getBaileys()
    const stream = await downloadContentFromMessage(node, 'sticker')
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const buf = Buffer.concat(chunks)
    if (buf.length) return buf
  } catch (e) {
    console.warn('[take] descarga directa falló, probando con m.quoted.download():', e?.message)
  }
  return await m.quoted?.download?.()
}

// ================= Modo debug =================
function tree(o, depth = 0, seen = new WeakSet()) {
  if (o === null || o === undefined) return String(o)
  if (typeof o === 'function') return 'fn'
  if (isBytes(o)) return `bytes(${o.length})`
  if (typeof o !== 'object') return typeof o === 'string' ? JSON.stringify(o.slice(0, 28)) : String(o)
  if (seen.has(o)) return '↺'
  seen.add(o)
  if (depth >= 5) return '{…}'
  const keys = Object.keys(o).filter((k) => !SKIP_KEYS.has(k))
  return '{' + keys.map((k) => {
    let v
    try { v = o[k] } catch { v = '?' }
    return `${k}:${tree(v, depth + 1, seen)}`
  }).join(', ') + '}'
}

async function debugInfo(conn, m) {
  const q = m.quoted
  const node = await findAudioSticker(conn, m)
  const original = await loadOriginal(conn, m)
  const lines = [
    `*DEBUG TAKE*`,
    `audio encontrado: ${node ? 'SÍ' : 'NO'}`,
    `mtype: ${q?.mtype} | mime: ${q?.mimetype}`,
    `claves de m.quoted: ${Object.keys(q || {}).filter((k) => !SKIP_KEYS.has(k)).join(', ')}`,
    `m.quoted.msg: ${tree(q?.msg)}`,
    `contextInfo.quotedMessage: ${tree(m.msg?.contextInfo?.quotedMessage)}`,
    `mensaje original en el store: ${original ? tree(original.message || original) : 'no encontrado'}`
  ]
  return lines.join('\n\n').slice(0, 3800)
}

// ================= Parche de proto =================
// stickerMessage.audioMessage (campo 26) y Message.audioStickerMessage (campo 134)
function patchProto(p) {
  const M = p?.Message
  if (!M || M.__audioStickerPatched) return
  if (!M.StickerMessage || !M.AudioMessage || !M.FutureProofMessage) return

  // Si la librería ya trae los dos campos (p. ej. ultra-baileys 7.0.1) NO se parchea:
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

// ================= Helpers de webp =================
function isWebpAnimated(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false
  if (buf.toString('ascii', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0) return true
  return buf.includes(Buffer.from('ANMF'))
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

// ================= Reenvío del sticker con audio =================
// El audio NO se vuelve a subir: se reutiliza el audioMessage que ya está en los servidores de WhatsApp.
async function resendAudioSticker(conn, m, webpBuffer, oldNode) {
  await ensurePatched()
  const { prepareWAMessageMedia, generateMessageIDV2, generateMessageID } = await getBaileys()

  const prepared = await prepareWAMessageMedia({ sticker: webpBuffer }, { upload: conn.waUploadToServer })
  const sticker = prepared?.stickerMessage
  if (!sticker) throw new Error('WhatsApp no aceptó la subida del sticker.')

  const isAnimated = Boolean(oldNode.isAnimated) || isWebpAnimated(webpBuffer)
  sticker.isAnimated = isAnimated
  sticker.width = 512
  sticker.height = 512
  const frame = isAnimated ? firstFrameLength(webpBuffer) : null
  if (frame) sticker.firstFrameLength = frame

  if (m.key?.id && m.message) {
    sticker.contextInfo = {
      stanzaId: m.key.id,
      participant: m.key.participant || m.key.remoteJid || undefined,
      quotedMessage: m.message
    }
  }

  const a = oldNode.audioMessage
  sticker.audioMessage = {
    url: a.url,
    mimetype: a.mimetype || 'audio/ogg; codecs=opus',
    fileSha256: a.fileSha256,
    fileLength: a.fileLength,
    seconds: a.seconds,
    ptt: false,
    mediaKey: a.mediaKey,
    fileEncSha256: a.fileEncSha256,
    directPath: a.directPath,
    mediaKeyTimestamp: a.mediaKeyTimestamp,
    waveform: a.waveform
  }

  const payload = {
    audioStickerMessage: { message: { stickerMessage: sticker } },
    messageContextInfo: { messageSecret: Crypto.randomBytes(32) }
  }

  const messageId = typeof generateMessageIDV2 === 'function'
    ? generateMessageIDV2(conn.user?.id)
    : typeof generateMessageID === 'function' ? generateMessageID() : undefined

  // type "text": sin esto el sticker con sonido se acepta pero no se muestra en el chat
  await conn.relayMessage(m.chat, payload, {
    ...(messageId ? { messageId } : {}),
    additionalAttributes: { type: 'text' }
  })
}

// ================= Comando =================
let handler = async (m, { conn, text }) => {
  if (!m.quoted) return m.reply(`*[ ℹ️ ] Responde al sticker.*`)

  // Modo debug: .take debug
  if (String(text || '').trim().toLowerCase() === 'debug') {
    return m.reply(await debugInfo(conn, m))
  }

  let [packname, ...author] = String(text || '').split('|')
  author = (author || []).join('|')

  // ---------- Sticker CON audio ----------
  const audioNode = await findAudioSticker(conn, m)
  if (audioNode) {
    try {
      const img = await downloadSticker(m, audioNode)
      if (!img || !img.length) return m.reply(`*[ ℹ️ ] No pude descargar el sticker.*`)
      const stiker = await addExif(img, packname || '', author || '')
      await resendAudioSticker(conn, m, stiker, audioNode)
      return
    } catch (e) {
      console.error('[take] Error con sticker con audio:', e)
      return m.reply(`*[ ❌ ] No se pudo cambiar el nombre del sticker con audio.*`)
    }
  }
  console.warn('[take] No se encontró audio en el sticker citado (se manda como sticker normal). Usa ".take debug" para ver la estructura.')

  // ---------- Sticker normal ----------
  let stiker = false
  try {
    let mime = m.quoted.mimetype || ''
    if (!/webp/.test(mime)) return m.reply(`*[ ℹ️ ] Responde al sticker.*`)
    let img = await m.quoted.download()
    if (!img) return m.reply(`*[ ℹ️ ] Responde al sticker.*`)
    stiker = await addExif(img, packname || '', author || '')
  } catch (e) {
    console.error(e)
    if (Buffer.isBuffer(e)) stiker = e
  } finally {
    if (stiker) conn.sendFile(m.chat, stiker, 'wm.webp', '', m)
    else return m.reply(`*[ ℹ️ ] Responde al sticker.*`)
  }
}
handler.help = ['wm']
handler.tags = ['sticker']
handler.command = ['take', 'wm']

export default handler
