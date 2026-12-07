import { createHash } from 'crypto'

// Texto que se muestra en el 'body' del anuncio
let club = 'Este es el contenido del body que quieres mostrar en la respuesta del anuncio.'

// Valida "nombre.edad"
const Reg = /^([^.]*)\.(\d+)$/

// Enlace de tus redes
const redes = "https://instagram.com/tu_perfil"

let handler = async function (m, { conn, text, args, usedPrefix, command }) {
    let user = global.db.data.users[m.sender]
    if (!user) user = global.db.data.users[m.sender] = {}

    // Nombre de ejemplo: nunca el número
    let pushName = (m.pushName || '').trim()
    let name2 = (pushName && !/^[\d\s+\-()]+$/.test(pushName)) ? pushName : 'Pantheon'

    if (user.registered === true) {
        return m.reply(`*🍚 Ya te encuentras registrado en mi base de datos.*\n*Si deseas eliminar tu registro usa la función \`#unreg\`*`)
    }

    if (!Reg.test(text)) return m.reply(`*🍚 Por favor, ingresa tu nombre y edad para registrarte en mi base de datos.*\n> *\`Ejemplo:\`*\n> ${usedPrefix + command} ${name2}.20`)

    let [_, name, age] = text.match(Reg) || []
    name = (name || '').trim()

    if (!name) return m.reply('*⚠️ El nombre no puede estar vacío.*')
    if (/^[\d\s+\-()]+$/.test(name)) return m.reply(`*⚠️ Escribe un nombre, no un número.*\n> *\`Ejemplo:\`*\n> ${usedPrefix + command} ${name2}.20`)
    if (!age) return m.reply('*⚠️ La edad no puede estar vacía.*')
    if (name.length >= 100) return m.reply('*⚠️ El nombre es demasiado largo.*')

    age = parseInt(age)
    if (age > 1000) return m.reply('*👴🏻 Qué haces acá, no deberías estar en el cementerio?*')
    if (age < 5) return m.reply('*👶🏻 Mirá el bebé quiere jugar al bot*')

    user.name = name
    user.regName = name
    user.age = age
    user.regTime = +new Date
    user.registered = true

    // Evita NaN si los campos no existían
    user.money = (user.money || 0) + 600
    user.diamantes = (user.diamantes || 0) + 15
    user.exp = (user.exp || 0) + 245
    user.joincount = (user.joincount || 0) + 12

    let sn = createHash('md5').update(m.sender).digest('hex')
    let regbot = `*\`.･:｡REGISTRO COMPLETO.•:｡\`*\n\n`
    regbot += `- *Nombre:* ${name}\n`
    regbot += `- *Edad:* ${age} años\n\n`
    regbot += `*RECOMPENSAS*\n\n> `
    regbot += `💎 15 Diamantes\n> `
    regbot += `💫 245 Exp\n> `
    regbot += `🎫 12 Tokens\n\n`
    regbot += `> ᥴ᥆ᥣ᥆ᥴᥲ *.profile* ⍴ᥲrᥲ ᥎ᥱr 𝗍ᥙ ⍴ᥱr𝖿іᥣ.`

    await m.react('💌')
    await conn.sendMessage(m.chat, {
        text: regbot,
        contextInfo: {
            externalAdReply: {
                title: '෫໋ׅׄ𝆬🍃ິ⃨ 𝖱𝖾𝗀𝗂𝗌𝗍𝗋𝗈 - 𝖯𝖺𝗇𝗍𝗁𝖾𝗈𝗇  ׄ ׄ𑁍̵ ֕︵۪۪۪۪᷼ ּ',
                body: club,
                thumbnailUrl: 'https://cdn.russellxz.click/86eb0211.jpg',
                sourceUrl: 'https://whatsapp.com/channel/0029Vb1X1TDElah1FEQ4xm0K',
                mediaType: 1,
                showAdAttribution: true,
                renderLargerThumbnail: true
            }
        }
    }, { quoted: m })
}

handler.help = ['reg']
handler.tags = ['rg']
handler.command = ['verify', 'verificar', 'reg', 'register', 'registrar']

export default handler