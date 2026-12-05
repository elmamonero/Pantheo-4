// plugins/take.js — .take / .wm  (cambiar nombre y autor de un sticker)
// Uso: responde a un sticker con  .take paquete|autor
//
// • Sticker normal        → se reenvía con el nuevo paquete y autor.
// • Sticker CON AUDIO     → se reenvía con el nuevo paquete y autor CONSERVANDO el audio.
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

// ================= Detección del sticker con audio =================
function unwrap(msg) {
  let n = msg
  for (let i = 0; i < 6 && n; i++) {
    const next =
      n.viewOnceMessage?.message ||
      n.viewOnceMessageV2?.message ||
      n.viewOnceMessageV2Extension?.message ||
      n.ephemeralMessage?.message ||
      n.documentWithCaptionMessage?.message ||
      n.editedMessage?.message
    if (!next) break
    n = next
  }
  return n || {}
}

// Del mensaje citado saca el nodo stickerMessage que trae audioMessage (si lo tiene)
function stickerNodeWithAudio(content) {
  const c = unwrap(content)
  const node = c.audioStickerMessage?.message?.stickerMessage || c.stickerMessage
  return node?.audioMessage ? node : null
}

function findAudioSticker(m) {
  const q = m.quoted

  // 1) Lo que el bot ya armó en m.quoted
  const own = q?.msg
  if (own?.audioMessage) return own
  if (own?.message?.stickerMessage?.audioMessage) return own.message.stickerMessage

  // 2) El mensaje citado "crudo"
  const candidates = [q?.fakeObj?.message, q?.message, m.msg?.contextInfo?.quotedMessage]
  const root = unwrap(m.message)
  for (const v of Object.values(root || {})) {
    if (v && typeof v === 'object' && v.contextInfo?.quotedMessage) candidates.push(v.contextInfo.quotedMessage)
  }
  for (const c of candidates) {
    if (!c) continue
    const node = stickerNodeWithAudio(c)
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

  sticker.audioMessage = { ...oldNode.audioMessage, ptt: false }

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

  let [packname, ...author] = String(text || '').split('|')
  author = (author || []).join('|')

  // ---------- Sticker CON audio ----------
  const audioNode = findAudioSticker(m)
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

