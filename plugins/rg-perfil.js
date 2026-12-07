import PhoneNumber from 'awesome-phonenumber'
import fetch from 'node-fetch'
import fs from 'fs'

var handler = async (m, { conn }) => {
    let who = m.mentionedJid && m.mentionedJid[0]
        ? m.mentionedJid[0]
        : m.quoted
            ? m.quoted.sender
            : m.fromMe
                ? conn.user.jid
                : m.sender

    let pp = await conn.profilePictureUrl(who, 'image').catch(_ => 'https://cdn.russellxz.click/3cf1a4dc.jpg')

    let userData = global.db.data.users[who]
    if (!userData) return m.reply('*⚠️ Ese usuario no está en mi base de datos.*')

    let { premium, level, description, diamantes, exp, registered, age, role, fechaNacimiento, habilidades } = userData

    age = (age && age > 0) ? age : 'Sin especificar'
    description = description || 'Sin descripción'
    fechaNacimiento = fechaNacimiento || 'Sin especificar'

    let savedName = userData.regName || userData.name
    let username = (registered && savedName)
        ? savedName
        : await conn.getName(who)

    let habTxt = (habilidades && habilidades.length)
        ? habilidades.map(h => `${h.nombre} (Nv. ${h.nivel})`).join(', ')
        : 'Ninguna'

    let noprem = `
ˏˋ───･ ｡ﾟ☆: *.☽.* :☆ﾟ｡ ･───ˊˎ
ㅤㅤ *\`𝐏𝐄𝐑𝐅𝐈𝐋 𝐃𝐄𝐋 𝐔𝐒𝐔𝐀𝐑𝐈𝐎\`*

👤 *Nombre:* ${username}
🏷️ *Tag:* @${who.replace(/@.+/, '')}
🍒 *Edad:* ${age}
🎂 *Nacimiento:* ${fechaNacimiento}
💌 *Registrado:* ${registered ? '✅' : '❌'}
🪪 *Premium:* ${premium ? '✅' : '❌'}
📝 *Descripción:* ${description}
🌀 *Habilidades:* ${habTxt}


╭─• *\`𝐑𝐄𝐂𝐔𝐑𝐒𝐎𝐒\`*
│ *💎 Diamantes* ${diamantes || 0}
│ *🆙 Nivel:* ${level || 0}
│ *💫 Exᴘ* ${exp || 0}
│ *🤍 Rango:* ${role || 'Novato'}
╰─────────────•

> By Pantheon Bot
`.trim()

    let prem = `╭─⪩ 𓆩 𝐔𝐒𝐔𝐀𝐑𝐈𝐎 𝐏𝐑𝐄𝐌𝐈𝐔𝐌 𓆪
│⧼👤⧽ *Usᴜᴀʀɪᴏ:* ${username}
│⧼🎂⧽ *Nᴀᴄɪᴍɪᴇɴᴛᴏ:* ${fechaNacimiento}
│⧼💌⧽ *Rᴇɢɪsᴛʀᴀᴅᴏ:* ${registered ? '✅' : '❌'}
│⧼🔱⧽ *Rᴏʟ:* Vip 👑
╰─────────────⪩

╭─⪩ 𓆩 𝐑𝐄𝐂𝐔𝐑𝐒𝐎𝐒 𓆪
│⧼💎⧽ *Dɪᴀᴍᴀɴᴛᴇs:* ${diamantes || 0}
│⧼🆙⧽ *Nɪᴠᴇʟ:* ${level || 0}
│⧼💫⧽ *Exᴘ:* ${exp || 0}
│⧼⚜️⧽ *Rᴀɴɢᴏ:* ${role || 'Novato'}
╰─────────────⪩`.trim()

    await conn.sendFile(
        m.chat,
        pp,
        'perfil.jpg',
        premium ? prem : noprem,
        m,
        rcanal,
        { mentions: [who] }
    )
}

handler.help = ['profile']
handler.register = true
handler.tags = ['rg']
handler.command = ['profile', 'perfil']

export default handler