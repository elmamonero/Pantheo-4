// Asistente de IA creado por PantheonShop
import axios from 'axios'

global.iaMemory = global.iaMemory || {}

const API_URL = 'https://api.orbitxspace.com/ai/gemini'
const API_KEY = 'sk_cec1e9cf-74bb-408f-9845-f1c4cf36843e'
const CREATOR = 'PantheonShop'
const MAX_HISTORY = 10      // mensajes guardados por chat (usuario + bot)
const MAX_SAVED_CHARS = 700 // máximo de caracteres guardados por respuesta del bot

// Detecta preguntas sobre quién creó el bot
const creatorRegex = /(qui[eé]n(es)?\s+(te\s+)?(cre[oó]|hizo|desarroll[oó]|program[oó]|fund[oó])|qui[eé]n\s+es\s+(tu|su)\s+(creador|due[ñn]o|desarrollador|programador)|(tu|su)\s+(creador|due[ñn]o|desarrollador)|qui[eé]n\s+te\s+hizo|who\s+(created|made|built|developed)\s+you)/i

let handler = async (m, { conn, usedPrefix, command, text }) => {
  const chatId = m.chat
  const query = (text || (m.quoted && (m.quoted.text || m.quoted.caption)) || '').trim()

  if (!query) {
    return conn.reply(
      m.chat,
      `*[ 🤖 ] Escribe tu pregunta.*\n\nEjemplos:\n• ${usedPrefix + command} ¿Qué es la relatividad?\n• ${usedPrefix + command} Explícame qué es una API\n• ${usedPrefix + command} reset (borra la memoria del chat)`,
      m
    )
  }

  if (!global.iaMemory[chatId]) global.iaMemory[chatId] = []

  const queryLower = query.toLowerCase()
  if (['reset', 'reiniciar', 'borrar'].includes(queryLower)) {
    global.iaMemory[chatId] = []
    return conn.reply(m.chat, `*[ 🤖 ] Memoria borrada. Empezamos una conversación nueva.*`, m)
  }

  // Respuesta directa cuando preguntan por el creador (no gasta llamada a la API)
  if (creatorRegex.test(query)) {
    return conn.reply(
      m.chat,
      `*[ 🤖 ] Fui creado por ${CREATOR}.*\nEstoy aquí para ayudarte con tus preguntas.`,
      m
    )
  }

  const basePrompt = `Eres un asistente de inteligencia artificial muy capaz, amable y claro, creado por ${CREATOR}.
INSTRUCCIONES:
- Si te preguntan quién te creó, desarrolló o programó, responde que fuiste creado por ${CREATOR}.
- Responde siempre en el idioma del usuario (por defecto español).
- Da respuestas precisas, útiles y bien explicadas, sin relleno innecesario.
- Si la pregunta es sencilla, responde breve; si es compleja, explica paso a paso.
- Si no sabes algo o no estás seguro, dilo con honestidad en vez de inventar.
- Usa el historial de la conversación para entender preguntas de seguimiento.
- Formato para WhatsApp: usa *negrita* con un solo asterisco, listas con guiones y no uses encabezados con #.`

  const history = global.iaMemory[chatId].map(h => `${h.role}: ${h.text}`).join('\n')
  const fullPrompt = history
    ? `${basePrompt}\n\nHistorial reciente de la conversación:\n${history}`
    : basePrompt

  try {
    await conn.sendPresenceUpdate('composing', m.chat).catch(() => {})

    const answer = await askGemini(query, fullPrompt)

    global.iaMemory[chatId].push({ role: 'Usuario', text: query })
    global.iaMemory[chatId].push({ role: 'Asistente', text: answer.slice(0, MAX_SAVED_CHARS) })

    if (global.iaMemory[chatId].length > MAX_HISTORY) {
      global.iaMemory[chatId] = global.iaMemory[chatId].slice(-MAX_HISTORY)
    }

    // WhatsApp tiene límite de largo por mensaje: se divide si hace falta
    const parts = splitText(answer, 3500)
    for (let i = 0; i < parts.length; i++) {
      await conn.reply(m.chat, parts[i], i === 0 ? m : null)
    }
  } catch (error) {
    // Solo el mensaje, para no imprimir headers ni la API key en consola
    console.error('[IA]', error.response?.status || '', error.message)

    let msg = `*[ 🤖 ] No pude procesar tu pregunta ahora mismo. Intenta de nuevo en unos segundos.*`
    if (error.response?.status === 401) msg = `*[ 🤖 ] Error de autenticación con la API. Revisa la API key.*`
    if (error.response?.status === 429) msg = `*[ 🤖 ] Demasiadas solicitudes. Espera un momento e intenta otra vez.*`
    if (error.code === 'ECONNABORTED') msg = `*[ 🤖 ] La IA tardó demasiado en responder. Intenta de nuevo.*`

    await conn.reply(m.chat, msg, m)
  }
}

handler.help = ['ia <pregunta>', 'gemini <pregunta>']
handler.tags = ['ai']
handler.command = ['ia', 'gemini', 'ai', 'geminis']
handler.register = true

export default handler

// --- API: Orbit (Gemini) ---
async function askGemini(query, prompt) {
  const q = `${prompt}\n\nPregunta actual del usuario: ${query}`

  const { data } = await axios.post(
    API_URL,
    { q },
    {
      headers: { apikey: API_KEY },
      timeout: 30000
    }
  )

  const raw = data?.result?.response || ''
  const clean = cleanResponse(raw)

  if (!clean) throw new Error('Respuesta vacía de la API')
  return clean
}

// Limpia enlaces basura y adapta el markdown al formato de WhatsApp
function cleanResponse(text) {
  return String(text)
    .replace(/https?:\/\/googleusercontent\.com\/\S+/gi, '')  // enlaces basura de la API
    .replace(/^#{1,6}\s*(.+)$/gm, '*$1*')                      // # Título -> *Título*
    .replace(/\*\*(.+?)\*\*/g, '*$1*')                         // **negrita** -> *negrita*
    .replace(/^\s*[\*\+]\s+/gm, '- ')                          // viñetas * o + -> -
    .replace(/^---+$/gm, '')                                   // separadores
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Divide textos largos sin cortar a mitad de línea cuando es posible
function splitText(text, max) {
  if (text.length <= max) return [text]

  const parts = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max)
    if (cut < max * 0.5) cut = max
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts
}
