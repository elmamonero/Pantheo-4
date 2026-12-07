import { createHash } from 'crypto'

const habilidadesDisponibles = [
    '🔥 Fuego Interior', '⚡ Descarga Rápida', '🧊 Hielo Mental', '🌪️ Golpe de Viento',
    '💥 Explosión Controlada', '🧠 Concentración', '🌀 Vórtice Arcano', '👊 Impacto Bestial'
]

const sleep = ms => new Promise(r => setTimeout(r, ms))
const soloNumeros = s => /^[\d\s+\-()]+$/.test(s)

// Valida DD/MM/AAAA y devuelve la fecha o null
function parseFecha(str) {
    const mt = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str)
    if (!mt) return null
    const [_, d, mo, y] = mt.map(Number)
    const f = new Date(y, mo - 1, d)
    if (f.getFullYear() !== y || f.getMonth() !== mo - 1 || f.getDate() !== d) return null
    if (y < 1900 || f > new Date()) return null
    return f
}

function calcularEdad(f) {
    const hoy = new Date()
    let edad = hoy.getFullYear() - f.getFullYear()
    const m = hoy.getMonth() - f.getMonth()
    if (m < 0 || (m === 0 && hoy.getDate() < f.getDate())) edad--
    return edad
}

let handler = async function (m, { conn, args, usedPrefix, command }) {
    let user = global.db.data.users[m.sender]
    if (!user) user = global.db.data.users[m.sender] = {}

    let pushName = (m.pushName || '').trim().split(' ')[0]
    let ejemploNombre = (pushName && !soloNumeros(pushName)) ? pushName : 'Pantheon'
    let ejemplo = `${usedPrefix + command} ${ejemploNombre} Bot 20 19/06/2005`

    if (user.registered === true) {
        return m.reply(`*🍚 Ya te encuentras registrado en mi base de datos.*\n*Si deseas eliminar tu registro usa la función \`#unreg\`*`)
    }

    if (args.length < 4) {
        return m.reply(`*✳️ Uso correcto:*\n${usedPrefix + command} Nombre Apellido Edad FechaNacimiento\n\n> *\`Ejemplo:\`*\n> ${ejemplo}`)
    }

    const [nombre, apellido, edadTxt, fechaTxt] = args

    if (soloNumeros(nombre) || soloNumeros(apellido)) {
        return m.reply(`*⚠️ El nombre y el apellido no pueden ser números.*\n> ${ejemplo}`)
    }
    if (nombre.length > 30 || apellido.length > 30) return m.reply('*⚠️ El nombre o apellido es demasiado largo.*')

    if (!/^\d+$/.test(edadTxt)) return m.reply(`*⚠️ La edad debe ser un número.*\n> ${ejemplo}`)
    const age = parseInt(edadTxt)
    if (age > 1000) return m.reply('*👴🏻 Qué haces acá, no deberías estar en el cementerio?*')
    if (age < 5) return m.reply('*👶🏻 Mirá el bebé quiere jugar al bot*')

    const fecha = parseFecha(fechaTxt)
    if (!fecha) return m.reply(`*⚠️ Fecha inválida.* Usa el formato DD/MM/AAAA.\n> ${ejemplo}`)
    if (Math.abs(calcularEdad(fecha) - age) > 1) {
        return m.reply('*⚠️ Tu edad no coincide con tu fecha de nacimiento.*')
    }

    await m.react('📥')

    const steps = [
        '🧠 Procesando tu registro...',
        '🔍 Verificando tus datos...',
        '📜 Revisando tu fecha de nacimiento...',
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

    let hab1 = habilidadesDisponibles[Math.floor(Math.random() * habilidadesDisponibles.length)]
    let hab2
    do {
        hab2 = habilidadesDisponibles[Math.floor(Math.random() * habilidadesDisponibles.length)]
    } while (hab2 === hab1)

    const nombreCompleto = `${nombre} ${apellido}`

    // Guardar registro
    user.name = nombreCompleto
    user.regName = nombreCompleto
    user.nombre = nombre
    user.apellido = apellido
    user.age = age
    user.fechaNacimiento = fechaTxt
    user.regTime = +new Date
    user.registered = true
    user.habilidades = [{ nombre: hab1, nivel: 1 }, { nombre: hab2, nivel: 1 }]

    // Recompensas
    user.money = (user.money || 0) + 600
    user.diamantes = (user.diamantes || 0) + 15
    user.exp = (user.exp || 0) + 245
    user.joincount = (user.joincount || 0) + 12

    let sn = createHash('md5').update(m.sender).digest('hex')
    let perfil = await conn.profilePictureUrl(m.sender, 'image').catch(_ => 'https://cdn.russellxz.click/86eb0211.jpg')

    let texto = `🎉 *¡Bienvenido a Pantheon Bot!*\n\n` +
        `👤 *Nombre:* ${nombreCompleto}\n` +
        `📅 *Edad:* ${age} años\n` +
        `🎂 *Fecha de nacimiento:* ${fechaTxt}\n` +
        `🗓️ *Registrado el:* ${new Date(user.regTime).toLocaleDateString('es-CO')}\n\n` +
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

    await conn.sendMessage(m.chat, { image: { url: perfil }, caption: texto }, { quoted: m })
    await m.react('🎮')
}

handler.help = ['reg']
handler.tags = ['rg']
handler.command = ['verify', 'verificar', 'reg', 'register', 'registrar']

export default handler