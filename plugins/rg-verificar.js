import { createHash } from 'crypto'

// Valida "nombre.edad"
const Reg = /^([^.]*)\.(\d+)$/

// Habilidades aleatorias de bienvenida
const habilidadesDisponibles = [
    '🔥 Fuego Interior', '⚡ Descarga Rápida', '🧊 Hielo Mental', '🌪️ Golpe de Viento',
    '💥 Explosión Controlada', '🧠 Concentración', '🌀 Vórtice Arcano', '👊 Impacto Bestial'
]

const sleep = ms => new Promise(r => setTimeout(r, ms))
const soloNumeros = s => /^[\d\s+\-()]+$/.test(s)

let handler = async function (m, { conn, text, usedPrefix, command }) {
    let user = global.db.data.users[m.sender]
    if (!user) user = global.db.data.users[m.sender] = {}

    // Nombre de ejemplo: nunca el número
    let pushName = (m.pushName || '').trim()
    let name2 = (pushName && !soloNumeros(pushName)) ? pushName : 'Pantheon'

    if (user.registered === true) {
        return m.reply(`*🍚 Ya te encuentras registrado en mi base de datos.*\n*Si deseas eliminar tu registro usa la función \`#unreg\`*`)
    }

    if (!Reg.test(text)) {
        return m.reply(`*🍚 Por favor, ingresa tu nombre y edad para registrarte en mi base de datos.*\n> *\`Ejemplo:\`*\n> ${usedPrefix + command} ${name2}.20`)
    }

    let [_, name, age] = text.match(Reg) || []
    name = (name || '').trim()

    if (!name) return m.reply('*⚠️ El nombre no puede estar vacío.*')
    if (soloNumeros(name)) return m.reply(`*⚠️ Escribe un nombre, no un número.*\n> *\`Ejemplo:\`*\n> ${usedPrefix + command} ${name2}.20`)
    if (!age) return m.reply('*⚠️ La edad no puede estar vacía.*')
    if (name.length >= 100) return m.reply('*⚠️ El nombre es demasiado largo.*')

    age = parseInt(age)
    if (age > 1000) return m.reply('*👴🏻 Qué haces acá, no deberías estar en el cementerio?*')
    if (age < 5) return m.reply('*👶🏻 Mirá el bebé quiere jugar al bot*')

    await m.react('📥')

    // Animación de progreso (el mensaje se edita)
    const steps = [
        '🧠 Procesando tu registro...',
        '🔍 Verificando tus datos...',
        '🎒 Preparando tu cartera inicial...',
        '💎 Generando tus recompensas...',
        '✅ Registro casi completo...',
        '🎉 ¡Bienvenido a *Pantheon Bot*!'
    ]

    let { key } = await conn.sendMessage(m.chat, { text: steps[0] }, { quoted: m })
    for (let i = 1; i < steps.length; i++) {
        await sleep(1050)
        await conn.sendMessage(m.chat, { text: steps[i], edit: key })
    }

    // Habilidades aleatorias distintas
    let hab1 = habilidadesDisponibles[Math.floor(Math.random() * habilidadesDisponibles.length)]
    let hab2
    do {
        hab2 = habilidadesDisponibles[Math.floor(Math.random() * habilidadesDisponibles.length)]
    } while (hab2 === hab1)

    // Guardar registro
    user.name = name
    user.regName = name
    user.age = age
    user.regTime = +new Date
    user.registered = true
    user.habilidades = [{ nombre: hab1, nivel: 1 }, { nombre: hab2, nivel: 1 }]

    // Recompensas (evita NaN si los campos no existían)
    user.money = (user.money || 0) + 600
    user.diamantes = (user.diamantes || 0) + 15
    user.exp = (user.exp || 0) + 245
    user.joincount = (user.joincount || 0) + 12

    let sn = createHash('md5').update(m.sender).digest('hex')
    let fecha = new Date(user.regTime).toLocaleDateString('es-CO')

    let perfil = await conn.profilePictureUrl(m.sender, 'image').catch(_ => 'https://cdn.russellxz.click/86eb0211.jpg')

    let texto = `🎉 *¡Bienvenido a Pantheon Bot!*\n\n` +
        `👤 *Nombre:* ${name}\n` +
        `📅 *Edad:* ${age} años\n` +
        `🗓️ *Registrado el:* ${fecha}\n\n` +
        `🎁 *Recompensas recibidas:*\n` +
        `💎 15 Diamantes\n` +
        `💫 245 Exp\n` +
        `🎫 12 Tokens\n` +
        `💰 600 Money\n\n` +
        `🌀 *Tus habilidades iniciales:*\n` +
        `1. ${hab1} (Nivel 1)\n` +
        `2. ${hab2} (Nivel 1)\n\n` +
        `🔑 *ID:* ${sn.slice(0, 8)}\n\n` +
        `✨ Usa *${usedPrefix}profile* para ver tu perfil.\n` +
        `¡Empieza tu aventura ahora! 🚀`

    await conn.sendMessage(m.chat, {
        image: { url: perfil },
        caption: texto
    }, { quoted: m })

    await m.react('🎮')
}

handler.help = ['reg']
handler.tags = ['rg']
handler.command = ['verify', 'verificar', 'reg', 'register', 'registrar']

export default handler