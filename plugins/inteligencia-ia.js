// Asistente de IA creado por PantheonShop
import axios from 'axios'

global.iaMemory = global.iaMemory || {}
global.iaLastReply = global.iaLastReply || {}

const API_URL = 'https://api.orbitxspace.com/ai/gemini'
const API_KEY = 'sk_cec1e9cf-74bb-408f-9845-f1c4cf36843e'
const CREATOR = 'PantheonShop'
const MAX_HISTORY = 10      // mensajes guardados por chat (usuario + bot)
const MAX_SAVED_CHARS = 700 // máximo de caracteres guardados por respuesta del bot

// ─────────────────────────────────────────────────────────────
//  RESPUESTAS PREDETERMINADAS (no gastan solicitudes de la API)
//  Solo se activan cuando TODO el mensaje coincide con el patrón,
//  así "hola, explícame la fotosíntesis" sí va a la IA.
//  Para agregar más: copia un bloque y cambia patrón y respuestas.
// ─────────────────────────────────────────────────────────────
const respuestasFijas = [
  {
    nombre: 'saludo',
    patron: /^(hola+|holi+s?|buenas|hey+|ey|hello|hi|ola|saludos|buen dia|buenos dias|buenas tardes|buenas noches|que tal|q tal|que onda|q onda|que hubo|quiubo|epa|wenas)( (bot|ia|ai|amigo|amiga|crack|compa|todos|a todos|gente))?$/,
    respuestas: [
      `¡Hola! 👋 ¿En qué te puedo ayudar hoy?`,
      `¡Hola! Pregúntame lo que quieras 🤖`,
      `¡Buenas! ¿Qué necesitas saber?`,
      `¡Hey! Estoy listo para ayudarte. ¿Qué quieres consultar?`,
      `¡Hola! ¿Cuál es tu duda?`
    ]
  },
  {
    nombre: 'estado',
    patron: /^(como estas|como esta|como andas|como te va|como te encuentras|que haces|que hace|que cuentas|que me cuentas|todo bien|como va todo|como amaneciste)( (bot|ia|ai|hoy|amigo))?$/,
    respuestas: [
      `¡Muy bien, gracias por preguntar! 😄 ¿En qué te ayudo?`,
      `Todo en orden por aquí. ¿Qué necesitas?`,
      `Funcionando al 100% ⚡ ¿Cuál es tu pregunta?`,
      `Excelente, listo para ayudarte. ¿Qué quieres saber?`
    ]
  },
  {
    nombre: 'gracias',
    patron: /^(gracias|muchas gracias|mil gracias|gracias bot|gracias ia|thx|thanks|thank you|grax|graciass+|te lo agradezco|ok gracias|vale gracias|listo gracias)$/,
    respuestas: [
      `¡De nada! 😊 Si necesitas algo más, aquí estoy.`,
      `Con gusto. ¿Algo más en lo que te pueda ayudar?`,
      `¡Para eso estoy! 🤖`,
      `Un placer ayudarte. Escríbeme cuando quieras.`
    ]
  },
  {
    nombre: 'despedida',
    patron: /^(adios|chao|chau|bye|hasta luego|hasta pronto|nos vemos|nos vemos luego|me voy|buenas noches bot|cuidate|hasta manana)( (bot|ia|ai|amigo))?$/,
    respuestas: [
      `¡Hasta luego! 👋 Aquí estaré cuando me necesites.`,
      `¡Nos vemos! Que tengas un excelente día.`,
      `¡Chao! Vuelve cuando quieras.`,
      `¡Cuídate! Aquí sigo para lo que necesites.`
    ]
  },
  {
    nombre: 'quien_eres',
    patron: /^(quien eres|quien eres tu|que eres|tu quien eres|como te llamas|cual es tu nombre|presentate|quien es este bot|eres un bot|eres una ia|eres real)$/,
    respuestas: [
      `Soy un asistente de inteligencia artificial creado por ${CREATOR}. Puedo responder preguntas, explicar temas, ayudarte a redactar y mucho más. 🤖`
    ]
  },
  {
    nombre: 'creador',
    patron: /^(quien te creo|quien te hizo|quien te programo|quien te desarrollo|quien es tu creador|quien es tu dueno|quien es tu desarrollador|quien es tu programador|tu creador|tu dueno|de quien eres|quien te creo tu|who created you|who made you)$/,
    respuestas: [
      `Fui creado por *${CREATOR}*. 🤖`
    ]
  },
  {
    nombre: 'ayuda',
    patron: /^(ayuda|help|menu|comandos|que puedes hacer|que sabes hacer|para que sirves|que haces tu|como te uso|como funciona|como se usa|como usarte|instrucciones)$/,
    respuestas: [
      `*[ 🤖 ] ¿Qué puedo hacer?*\n\n- Responder preguntas de cualquier tema\n- Explicar conceptos paso a paso\n- Ayudarte a redactar textos\n- Traducir y resumir\n- Ayudar con código y tareas\n\nSolo escribe tu pregunta después del comando.\nUsa *reset* para borrar la memoria de la conversación.`
    ]
  },
  {
    nombre: 'confirmacion',
    patron: /^(ok|okay|okey|oki|vale|listo|entendido|perfecto|genial|excelente|bien|bueno|dale|de acuerdo|ya|va|sip|si|claro)$/,
    respuestas: [
      `👍 Perfecto. Si tienes otra pregunta, dime.`,
      `¡Listo! Aquí sigo por si necesitas algo más.`,
      `Entendido. ¿Algo más en lo que te ayude?`
    ]
  }
]

// Quita tildes, signos y espacios de más para comparar mensajes
const normalizar = (t) =>
  String(t)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/(.)\1{3,}/g, '$1$1')   // "holaaaaa" -> "holaa"
    .replace(/\s+/g, ' ')
    .trim()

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

  const queryNorm = normalizar(query)

  if (['reset', 'reiniciar', 'borrar'].includes(queryNorm)) {
    global.iaMemory[chatId] = []
    return conn.reply(m.chat, `*[ 🤖 ] Memoria borrada. Empezamos una conversación nueva.*`, m)
  }

  // --- RESPUESTAS PREDETERMINADAS: no llaman a la API ---
  for (const regla of respuestasFijas) {
    if (regla.patron.test(queryNorm)) {
      return conn.reply(m.chat, elegirRespuesta(chatId, regla.respuestas), m)
    }
  }

  // --- PROMPT DE IA CON HISTORIAL ---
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

// Elige una respuesta al azar sin repetir la anterior en el mismo chat
function elegirRespuesta(chatId, lista) {
  let opciones = lista.filter(r => r !== global.iaLastReply[chatId])
  if (!opciones.length) opciones = lista
  const elegida = opciones[Math.floor(Math.random() * opciones.length)]
  global.iaLastReply[chatId] = elegida
  return elegida
}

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
