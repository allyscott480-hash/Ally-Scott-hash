const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadMediaMessage,
    delay
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'silent' });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const settings = {
    botName: 'ALLY SCOTT - VIPER SEC-BOT',
    ownerNumber: '255602945578',
    antiLink: true,
    antiDelete: true,
    autoStatusLike: true,
    statusSaver: true,
    autoStatusReply: false,
    statusReplyText: 'Thanks for replying to my WhatsApp status. — ALLY SCOTT',
    menuStyle: 'CYBER BLUE',
    startTime: Date.now()
};

const messageStore = new Map();
const chatStore = new Map();
const savedStatuses = [];
const statusReplySeen = new Set();

const MAX_CHATS = 100;
const MAX_MESSAGES_PER_CHAT = 100;
const MAX_STORED_MESSAGES = 3000;
const MAX_SAVED_STATUSES = 15;

let sock = null;
let authState = null;
let isStarting = false;
let reconnectTimer = null;

const botStats = {
    messages: 0,
    commands: 0,
    statuses: 0
};

function formatRuntime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${d}d ${h}h ${m}m ${s}s`;
}

function isOwnerMessage(msg) {
    const sender = msg.key.participant || msg.key.remoteJid || '';
    const ownerJid = settings.ownerNumber + '@s.whatsapp.net';
    return Boolean(msg.key.fromMe) || sender === ownerJid;
}

function isViewOnceMessage(message) {
    const m = message || {};
    return Boolean(
        m.viewOnceMessage ||
        m.viewOnceMessageV2 ||
        m.viewOnceMessageV2Extension
    );
}

function unwrapMessage(message) {
    let m = message;
    while (
        m?.ephemeralMessage?.message ||
        m?.deviceSentMessage?.message
    ) {
        m = m.ephemeralMessage?.message || m.deviceSentMessage?.message;
    }
    return m || {};
}

function extractMessageText(message) {
    const m = unwrapMessage(message);
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.listResponseMessage?.title ||
        m.templateButtonReplyMessage?.displayText ||
        ''
    );
}

function getCommand(text) {
    const trimmed = String(text || '').trim();
    const withoutPrefix = trimmed.replace(/^[.!#]/, '');
    const parts = withoutPrefix.split(/\s+/);

    return {
        command: (parts.shift() || '').toLowerCase(),
        args: parts,
        raw: parts.join(' ')
    };
}

function makeFancy(input) {
    return [...input].map(char => {
        const code = char.codePointAt(0);

        if (code >= 65 && code <= 90) {
            return String.fromCodePoint(0x1D400 + code - 65);
        }

        if (code >= 97 && code <= 122) {
            return String.fromCodePoint(0x1D41A + code - 97);
        }

        return char;
    }).join('');
}

function getThemeIcon() {
    const icons = {
        'CYBER BLUE': '🔵',
        'MATRIX GREEN': '🟢',
        'PURPLE HACKER': '🟣',
        'GOLD PRO': '🟡'
    };

    return icons[settings.menuStyle] || '🔵';
}

function buildMenu() {
    const uptime = formatRuntime(
        Math.floor((Date.now() - settings.startTime) / 1000)
    );

    return `
╭━━━━━━━━━━━━━━━━━━━━━━╮
       🐍 *VIPER SEC-BOT*
          *ALLY SCOTT*
╰━━━━━━━━━━━━━━━━━━━━━━╯

${getThemeIcon()} *${settings.menuStyle}*
⚡ SYSTEM: ${sock?.user ? 'ONLINE' : 'STARTING'}
⏱️ UPTIME: ${uptime}

╭━━〔 01 • STATUS CENTER 〕
┃ .status
┃ .autolike on/off
┃ .statusreply on/off
┃ .statusreplytext <text>
╰━━━━━━━━━━━━━━━━━━━━

╭━━〔 02 • TEXT CENTER 〕
┃ .fancy <text>
┃ .repeat <1-10> <text>
╰━━━━━━━━━━━━━━━━━━━━

╭━━〔 03 • CYBER TOOLS 〕
┃ .device
┃ .hash <text>
┃ .base64 encode <text>
┃ .base64 decode <text>
┃ .terminal
╰━━━━━━━━━━━━━━━━━━━━

╭━━〔 04 • BOT MANAGEMENT 〕
┃ .stats
┃ .ping
┃ .system
┃ .runtime
┃ .menustyle [theme]
╰━━━━━━━━━━━━━━━━━━━━

╭━━〔 05 • VIPER ASSISTANT 〕
┃ .unlock
┃ .features
┃ .developer
┃ .about
┃ .version
┃ .credits
╰━━━━━━━━━━━━━━━━━━━━

╭━━〔 06 • EXISTING SETTINGS 〕
┃ .antilink on/off
┃ .antidelete on/off
╰━━━━━━━━━━━━━━━━━━━━

*DEVELOPER: ALLY SCOTT*
*POWERED BY VIPER SEC-BOT*
`;
}
function recordChatMessage(msg) {
    const jid = msg.key.remoteJid;

    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) {
        return;
    }

    if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@g.us')) {
        return;
    }

    const id = msg.key.id;
    if (!id) return;

    const text = extractMessageText(msg.message);
    if (!text) return;

    if (!chatStore.has(jid)) {
        chatStore.set(jid, {
            jid,
            name: msg.pushName ||
                (jid.endsWith('@g.us') ? 'WhatsApp Group' : jid.split('@')[0]),
            messages: [],
            lastMessage: '',
            lastTime: 0
        });
    }

    const chat = chatStore.get(jid);

    if (msg.pushName && !jid.endsWith('@g.us')) {
        chat.name = msg.pushName;
    }

    if (chat.messages.some(item => item.id === id)) return;

    const timestamp = msg.messageTimestamp
        ? Number(msg.messageTimestamp) * 1000
        : Date.now();

    const sender = msg.key.participant || jid;

    chat.messages.push({
        id,
        fromMe: Boolean(msg.key.fromMe),
        senderName: msg.key.fromMe
            ? 'ALLY SCOTT'
            : (msg.pushName || sender.split('@')[0]),
        text,
        timestamp
    });

    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
        chat.messages.splice(
            0,
            chat.messages.length - MAX_MESSAGES_PER_CHAT
        );
    }

    chat.lastMessage = text;
    chat.lastTime = timestamp;

    if (chatStore.size > MAX_CHATS) {
        const oldest = [...chatStore.values()]
            .sort((a, b) => a.lastTime - b.lastTime)[0];

        if (oldest) chatStore.delete(oldest.jid);
    }
}

function saveMessageForAntiDelete(msg) {
    if (!msg.key?.id || !msg.key?.remoteJid) return;
    if (isViewOnceMessage(msg.message)) return;

    const key = msg.key.remoteJid + ':' + msg.key.id;
    messageStore.set(key, msg);

    if (messageStore.size > MAX_STORED_MESSAGES) {
        const oldestKey = messageStore.keys().next().value;
        messageStore.delete(oldestKey);
    }
}

function secureCompare(a, b) {
    const first = Buffer.from(String(a));
    const second = Buffer.from(String(b));

    return first.length === second.length &&
        crypto.timingSafeEqual(first, second);
}

function requireDashboardAuth(req, res, next) {
    const username = process.env.DASH_USER;
    const password = process.env.DASH_PASS;

    if (!username || !password) {
        return res.status(503).send(
            'Dashboard credentials are not configured.'
        );
    }

    const auth = req.headers.authorization || '';
    const parts = auth.split(' ');

    if (parts.length === 2 && parts[0] === 'Basic') {
        try {
            const decoded = Buffer.from(parts[1], 'base64').toString('utf8');
            const index = decoded.indexOf(':');

            if (index !== -1) {
                const user = decoded.slice(0, index);
                const pass = decoded.slice(index + 1);

                if (
                    secureCompare(user, username) &&
                    secureCompare(pass, password)
                ) {
                    return next();
                }
            }
        } catch (error) {
            console.log('Dashboard authentication error');
        }
    }

    res.setHeader(
        'WWW-Authenticate',
        'Basic realm="SCOTT BOT PRIVATE DASHBOARD"'
    );

    return res.status(401).send('Authentication required');
}

// WEB SERVER

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.post('/api/pair', async (req, res) => {
    let phone = req.body.phone;

    if (!phone) {
        return res.status(400).json({
            error: 'Please provide a valid phone number!'
        });
    }

    phone = phone.replace(/[^0-9]/g, '');

    if (!/^[0-9]{10,15}$/.test(phone)) {
        return res.status(400).json({
            error: 'Invalid phone number!'
        });
    }

    if (!sock || !authState) {
        return res.status(503).json({
            error: 'Bot is still starting. Try again shortly.'
        });
    }

    try {
        if (!authState.creds.registered) {
            await delay(1500);
            const pairingCode = await sock.requestPairingCode(phone);

            return res.json({
                success: true,
                code: pairingCode
            });
        }

        return res.status(409).json({
            error: 'Bot session is already active!'
        });

    } catch (error) {
        console.error('PAIRING ERROR:', error);

        return res.status(500).json({
            error: 'Unable to generate pairing code.'
        });
    }
});

app.get('/dashboard', requireDashboardAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/api/chats', requireDashboardAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    const chats = [...chatStore.values()]
        .sort((a, b) => b.lastTime - a.lastTime)
        .map(chat => ({
            jid: chat.jid,
            name: chat.name,
            lastMessage: chat.lastMessage,
            lastTime: chat.lastTime,
            messages: chat.messages
        }));

    res.json({
        success: true,
        totalChats: chats.length,
        chats
    });
});

app.get('/status', (req, res) => {
    res.json({
        bot: settings.botName,
        status: sock?.user ? 'ONLINE' : 'STARTING',
        dashboard: 'READ ONLY',
        totalChats: chatStore.size,
        features: {
            antiLink: settings.antiLink,
            antiDelete: settings.antiDelete,
            autoStatusLike: settings.autoStatusLike,
            statusSaver: settings.statusSaver,
            autoStatusReply: settings.autoStatusReply
        },
        uptime: Math.floor((Date.now() - settings.startTime) / 1000)
    });
});

// STATUS SAVER

async function saveIncomingStatus(msg) {
    if (!settings.statusSaver || isViewOnceMessage(msg.message)) return;

    const m = unwrapMessage(msg.message);

    const mediaType = m.imageMessage
        ? 'image'
        : (m.videoMessage ? 'video' : null);

    if (!mediaType) return;

    try {
        const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            {
                logger,
                reuploadRequest: sock.updateMediaMessage
            }
        );

        if (!buffer || !Buffer.isBuffer(buffer)) return;

        savedStatuses.push({
            buffer,
            type: mediaType,
            caption: m.imageMessage?.caption || m.videoMessage?.caption || '',
            sender: msg.key.participant || 'Unknown contact',
            savedAt: Date.now()
        });

        while (savedStatuses.length > MAX_SAVED_STATUSES) {
            savedStatuses.shift();
        }

        botStats.statuses++;

    } catch (error) {
        console.log('STATUS SAVE ERROR:', error.message);
    }
}

async function handleStatusMessage(msg) {
    if (msg.key.fromMe) return;

    await saveIncomingStatus(msg);

    if (
        settings.autoStatusLike &&
        msg.key.participant
    ) {
        try {
            await sock.sendMessage(
                'status@broadcast',
                {
                    react: {
                        text: '❤️',
                        key: msg.key
                    }
                },
                {
                    statusJidList: [msg.key.participant]
                }
            );

        } catch (error) {
            console.log('Status reaction failed:', error.message);
        }
    }
}

async function handleStatusReply(msg, from, text) {
    if (!settings.autoStatusReply || !from.endsWith('@s.whatsapp.net')) {
        return;
    }

    const context =
        msg.message?.extendedTextMessage?.contextInfo ||
        msg.message?.imageMessage?.contextInfo ||
        msg.message?.videoMessage?.contextInfo;

    if (context?.remoteJid !== 'status@broadcast') return;

    const key = msg.key.participant || from;

    if (statusReplySeen.has(key)) return;

    statusReplySeen.add(key);

    try {
        await sock.sendMessage(from, {
            text: settings.statusReplyText
        }, { quoted: msg });

    } catch (error) {
        console.log('Status auto reply failed:', error.message);
    }
}
async function handleCommand(msg, from, text) {
    const parsed = getCommand(text);
    const command = parsed.command;
    const args = parsed.args;
    const input = parsed.raw;
    const isOwner = isOwnerMessage(msg);

    if (!command) return;

    const ownerOnly = new Set([
        'status',
        'stats',
        'menustyle',
        'autolike',
        'statusreply',
        'statusreplytext',
        'antilink',
        'antidelete',
        'system',
        'runtime'
    ]);

    if (ownerOnly.has(command) && !isOwner) {
        await sock.sendMessage(from, {
            text: '🚫 ACCESS DENIED. This command belongs to Ally Scott.'
        }, { quoted: msg });
        return;
    }

    botStats.commands++;

    // MENU
    if (command === 'menu' || command === 'help') {
        await sock.sendMessage(from, {
            text: buildMenu()
        }, { quoted: msg });
        return;
    }

    // STATUS SAVER
    if (command === 'status') {
        if (!savedStatuses.length) {
            await sock.sendMessage(from, {
                text: '📭 No saved viewable statuses yet. Status Saver keeps up to 15 recent image/video statuses temporarily while the bot is online.'
            }, { quoted: msg });
            return;
        }

        await sock.sendMessage(from, {
            text: `📥 *VIPER STATUS SAVER*\nSaved items: ${savedStatuses.length}\nSending saved media to this chat...`
        }, { quoted: msg });

        for (const item of savedStatuses) {
            const caption =
                `🐍 *VIPER STATUS SAVER*\n` +
                `From: ${item.sender}\n` +
                `${item.caption || ''}`;

            if (item.type === 'image') {
                await sock.sendMessage(from, {
                    image: item.buffer,
                    caption
                });
            } else {
                await sock.sendMessage(from, {
                    video: item.buffer,
                    caption
                });
            }
        }
        return;
    }

    // AUTO STATUS LIKE
    if (command === 'autolike') {
        const value = (args[0] || '').toLowerCase();

        if (value !== 'on' && value !== 'off') {
            await sock.sendMessage(from, {
                text: `Auto Status Like: ${settings.autoStatusLike ? 'ON ❤️' : 'OFF'}\nUse: .autolike on OR .autolike off`
            }, { quoted: msg });
            return;
        }

        settings.autoStatusLike = value === 'on';

        await sock.sendMessage(from, {
            text: settings.autoStatusLike
                ? '❤️ AUTO STATUS LIKE ENABLED'
                : '❌ AUTO STATUS LIKE DISABLED'
        }, { quoted: msg });
        return;
    }

    // STATUS AUTO REPLY
    if (command === 'statusreply') {
        const value = (args[0] || '').toLowerCase();

        if (value !== 'on' && value !== 'off') {
            await sock.sendMessage(from, {
                text: `Status Auto Reply: ${settings.autoStatusReply ? 'ON' : 'OFF'}\nUse: .statusreply on OR .statusreply off`
            }, { quoted: msg });
            return;
        }

        settings.autoStatusReply = value === 'on';

        await sock.sendMessage(from, {
            text: settings.autoStatusReply
                ? '💬 STATUS AUTO REPLY ENABLED. It only replies to private messages that quote your status.'
                : '💬 STATUS AUTO REPLY DISABLED'
        }, { quoted: msg });
        return;
    }

    if (command === 'statusreplytext') {
        if (!input) {
            await sock.sendMessage(from, {
                text: 'Usage: .statusreplytext Your reply message'
            }, { quoted: msg });
            return;
        }

        settings.statusReplyText = input.slice(0, 500);

        await sock.sendMessage(from, {
            text: '✅ Status auto-reply message updated.'
        }, { quoted: msg });
        return;
    }

    // TEXT STYLER
    if (command === 'fancy') {
        await sock.sendMessage(from, {
            text: input ? makeFancy(input) : 'Usage: .fancy Your Text'
        }, { quoted: msg });
        return;
    }

    // TEXT REPEATER
    if (command === 'repeat') {
        const count = Number(args[0]);
        const content = args.slice(1).join(' ');

        if (
            !Number.isInteger(count) ||
            count < 1 ||
            count > 10 ||
            !content
        ) {
            await sock.sendMessage(from, {
                text: 'Usage: .repeat 5 Hello (maximum 10 repetitions)'
            }, { quoted: msg });
            return;
        }

        await sock.sendMessage(from, {
            text: Array(count).fill(content).join('\n')
        }, { quoted: msg });
        return;
    }

    // BOT STATISTICS
    if (command === 'stats') {
        await sock.sendMessage(from, {
            text:
                '🐍 *VIPER BOT STATISTICS*\n\n' +
                `📩 Messages processed: ${botStats.messages}\n` +
                `⚙️ Commands used: ${botStats.commands}\n` +
                `📸 Status media saved: ${savedStatuses.length}\n` +
                `💬 Chats recorded: ${chatStore.size}\n` +
                `⏱️ Uptime: ${formatRuntime(Math.floor((Date.now() - settings.startTime) / 1000))}\n` +
                `🎨 Menu theme: ${settings.menuStyle}\n\n` +
                '*DEVELOPER: ALLY SCOTT*'
        }, { quoted: msg });
        return;
    }

    // MENU STYLE
    if (command === 'menustyle') {
        const themes = [
            'CYBER BLUE',
            'MATRIX GREEN',
            'PURPLE HACKER',
            'GOLD PRO'
        ];

        const requested = args.join(' ').toUpperCase();

        if (requested && themes.includes(requested)) {
            settings.menuStyle = requested;
        } else if (!requested) {
            const current = themes.indexOf(settings.menuStyle);
            settings.menuStyle = themes[(current + 1) % themes.length];
        } else {
            await sock.sendMessage(from, {
                text: 'Themes: CYBER BLUE, MATRIX GREEN, PURPLE HACKER, GOLD PRO\nExample: .menustyle MATRIX GREEN'
            }, { quoted: msg });
            return;
        }

        await sock.sendMessage(from, {
            text: `🎨 MENU STYLE UPDATED: ${settings.menuStyle}\nSend .menu to view.`
        }, { quoted: msg });
        return;
    }

    // DEVICE INFORMATION
    if (command === 'device') {
        await sock.sendMessage(from, {
            text:
                '💻 *VIPER HOST INFORMATION*\n\n' +
                `Platform: ${process.platform}\n` +
                `Node.js: ${process.version}\n` +
                `Architecture: ${process.arch}\n` +
                `Runtime: ${formatRuntime(Math.floor(process.uptime()))}`
        }, { quoted: msg });
        return;
    }

    // SHA-256 HASH
    if (command === 'hash') {
        if (!input) {
            await sock.sendMessage(from, {
                text: 'Usage: .hash Your Text'
            }, { quoted: msg });
            return;
        }

        const result = crypto.createHash('sha256')
            .update(input)
            .digest('hex');

        await sock.sendMessage(from, {
            text: `🔐 *SHA-256 HASH*\n\n${result}`
        }, { quoted: msg });
        return;
    }

    // BASE64
    if (command === 'base64') {
        const mode = (args[0] || '').toLowerCase();
        const value = args.slice(1).join(' ');

        if (!value || !['encode', 'decode'].includes(mode)) {
            await sock.sendMessage(from, {
                text: 'Usage:\n.base64 encode Hello\n.base64 decode SGVsbG8='
            }, { quoted: msg });
            return;
        }

        try {
            const result = mode === 'encode'
                ? Buffer.from(value, 'utf8').toString('base64')
                : Buffer.from(value, 'base64').toString('utf8');

            await sock.sendMessage(from, {
                text: result
            }, { quoted: msg });

        } catch (error) {
            await sock.sendMessage(from, {
                text: 'Base64 conversion failed.'
            }, { quoted: msg });
        }
        return;
    }

    // VIPER TERMINAL
    if (command === 'terminal') {
        await sock.sendMessage(from, {
            text:
                '╭━━〔 VIPER TERMINAL 〕\n' +
                '┃ SYSTEM: ONLINE\n' +
                '┃ DEVELOPER: ALLY SCOTT\n' +
                '┃ ENGINE: BAILEYS\n' +
                '┃ MODE: PERSONAL BOT\n' +
                '╰━━━━━━━━━━━━━━━━\n\n' +
                '🐍 VIPER SEC-BOT READY.'
        }, { quoted: msg });
        return;
    }

    // BOT INFORMATION
    const infoResponses = {
        unlock:
            '🐍 *VIPER BOT ASSISTANT*\n\n' +
            'Welcome to ALLY SCOTT VIPER SEC-BOT.\n' +
            'Use .features to see available bot features.\n' +
            'Use .developer to learn about the developer.',

        features:
            '🐍 *VIPER SEC-BOT FEATURES*\n\n' +
            'STATUS:\n.status\n.autolike on/off\n.statusreply on/off\n.statusreplytext\n\n' +
            'TEXT:\n.fancy\n.repeat\n\n' +
            'CYBER:\n.device\n.hash\n.base64\n.terminal\n\n' +
            'BOT:\n.stats\n.menustyle\n.ping\n.system\n.runtime\n\n' +
            'Sticker conversion is not included in this build because no image-conversion dependency or FFmpeg is installed.',

        developer:
            '👨‍💻 *DEVELOPER INFORMATION*\n\n' +
            'Name: ALLY SCOTT\n' +
            'Project: VIPER SEC-BOT\n' +
            'Role: Developer',

        about:
            '🐍 *ALLY SCOTT - VIPER SEC-BOT*\n\n' +
            'A personal WhatsApp automation bot built with Baileys, Express and Pino.',

        version:
            '🐍 VIPER SEC-BOT\nVersion: 1.1 PRO MAX\nDeveloper: ALLY SCOTT',

        credits:
            '💎 POWERED BY ALLY SCOTT\nThank you for using VIPER SEC-BOT.'
    };

    if (Object.prototype.hasOwnProperty.call(infoResponses, command)) {
        await sock.sendMessage(from, {
            text: infoResponses[command]
        }, { quoted: msg });
        return;
    }

    // PING
    if (command === 'ping') {
        const start = Date.now();

        await sock.sendMessage(from, {
            text: `🏓 VIPER PONG!\nResponse: ${Date.now() - start}ms\nSYSTEM ONLINE ✅`
        }, { quoted: msg });
        return;
    }

    // SYSTEM INFORMATION
    if (command === 'system') {
        await sock.sendMessage(from, {
            text:
                `🤖 ${settings.botName}\n\n` +
                `Status: ${sock?.user ? 'ONLINE' : 'STARTING'}\n` +
                `Dashboard: READ ONLY\n` +
                `Chats recorded: ${chatStore.size}\n\n` +
                `Anti-Link: ${settings.antiLink ? 'ON' : 'OFF'}\n` +
                `Anti-Delete: ${settings.antiDelete ? 'ON' : 'OFF'}\n` +
                `Auto Status Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}\n` +
                `Status Auto Reply: ${settings.autoStatusReply ? 'ON' : 'OFF'}`
        }, { quoted: msg });
        return;
    }

    // RUNTIME
    if (command === 'runtime') {
        await sock.sendMessage(from, {
            text: `⏱️ BOT RUNTIME\n\n${formatRuntime(Math.floor((Date.now() - settings.startTime) / 1000))}`
        }, { quoted: msg });
        return;
    }

    // ANTI-LINK SETTING
    if (command === 'antilink') {
        if (!isOwner) return;

        const value = (args[0] || '').toLowerCase();

        if (!['on', 'off'].includes(value)) {
            await sock.sendMessage(from, {
                text: `Anti-Link is ${settings.antiLink ? 'ON' : 'OFF'}.\nUse .antilink on/off`
            }, { quoted: msg });
            return;
        }

        settings.antiLink = value === 'on';

        await sock.sendMessage(from, {
            text: `🛡️ Anti-Link ${settings.antiLink ? 'ENABLED' : 'DISABLED'}`
        }, { quoted: msg });
        return;
    }

    // ANTI-DELETE SETTING
    if (command === 'antidelete') {
        if (!isOwner) return;

        const value = (args[0] || '').toLowerCase();

        if (!['on', 'off'].includes(value)) {
            await sock.sendMessage(from, {
                text: `Anti-Delete is ${settings.antiDelete ? 'ON' : 'OFF'}.\nUse .antidelete on/off`
            }, { quoted: msg });
            return;
        }

        settings.antiDelete = value === 'on';

        await sock.sendMessage(from, {
            text: `👁️ Anti-Delete ${settings.antiDelete ? 'ENABLED' : 'DISABLED'}`
        }, { quoted: msg });
        return;
    }
}
async function startScottHackerBot() {
    if (isStarting) return;

    isStarting = true;

    try {
        const { state, saveCreds } =
            await useMultiFileAuthState('./session');

        authState = state;

        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            logger,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            generateHighQualityLinkPreview: true
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async update => {
            const { connection, lastDisconnect } = update;

            if (connection === 'open') {
                console.log('✅ ALLY SCOTT VIPER SEC-BOT ONLINE!');
            }

            if (connection === 'close') {
                const statusCode =
                    lastDisconnect?.error?.output?.statusCode;

                const shouldReconnect =
                    statusCode !== DisconnectReason.loggedOut;

                console.log('❌ BOT DISCONNECTED');

                sock = null;

                if (shouldReconnect) {
                    if (reconnectTimer) clearTimeout(reconnectTimer);

                    reconnectTimer = setTimeout(() => {
                        startScottHackerBot();
                    }, 5000);

                } else {
                    console.log(
                        'Session logged out. Pair again to reconnect.'
                    );
                }
            }
        });

        isStarting = false;

        // INCOMING MESSAGES
        sock.ev.on('messages.upsert', async chatUpdate => {
            for (const msg of chatUpdate.messages) {
                try {
                    if (!msg.message) continue;

                    const from = msg.key.remoteJid;
                    if (!from) continue;

                    // STATUS HANDLER
                    if (from === 'status@broadcast') {
                        await handleStatusMessage(msg);
                        continue;
                    }

                    // IGNORE CHANNEL NEWSLETTERS
                    if (from.endsWith('@newsletter')) continue;

                    if (chatUpdate.type === 'notify') {
                        recordChatMessage(msg);
                    }

                    botStats.messages++;

                    saveMessageForAntiDelete(msg);

                    const text =
                        extractMessageText(msg.message).trim();

                    if (!text) continue;

                    await handleStatusReply(msg, from, text);

                    const isGroup = from.endsWith('@g.us');
                    const sender = msg.key.participant || from;
                    const isOwner = isOwnerMessage(msg);

                    // EXISTING ANTI-LINK PROTECTION
                    const containsLink =
                        /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/)/i.test(text);

                    if (
                        isGroup &&
                        settings.antiLink &&
                        containsLink &&
                        !isOwner
                    ) {
                        try {
                            await sock.sendMessage(from, {
                                delete: msg.key
                            });

                            await sock.sendMessage(from, {
                                text:
                                    `🛡️ *ANTI-LINK PROTECTION*\n\n` +
                                    `@${sender.split('@')[0]}, links are not allowed here.\n\n` +
                                    '*Powered by Ally Scott*',
                                mentions: [sender]
                            });

                        } catch (error) {
                            console.log('Anti-link error:', error.message);
                        }

                        continue;
                    }

                    await handleCommand(msg, from, text);

                } catch (error) {
                    console.error('MESSAGE ENGINE ERROR:', error);
                }
            }
        });

        // EXISTING ANTI-DELETE NOTIFICATION
        sock.ev.on('messages.update', async updates => {
            for (const update of updates) {
                try {
                    const protocol =
                        update.update?.message?.protocolMessage ||
                        update.update?.protocolMessage;

                    if (!protocol || protocol.type !== 0) continue;

                    const deletedKey = protocol.key;
                    if (!deletedKey?.id) continue;

                    const storageKey =
                        deletedKey.remoteJid + ':' + deletedKey.id;

                    const originalMsg =
                        messageStore.get(storageKey);

                    if (originalMsg && settings.antiDelete) {
                        const from = deletedKey.remoteJid;

                        const deleter =
                            update.key?.participant ||
                            deletedKey.participant ||
                            from;

                        const deletedText =
                            extractMessageText(originalMsg.message) ||
                            '[Message / Media]';

                        await sock.sendMessage(from, {
                            text:
                                `👁️ *DELETED MESSAGE NOTICE*\n\n` +
                                `Sender: @${deleter.split('@')[0]}\n\n` +
                                `Message: ${deletedText}\n\n` +
                                '*Powered by Ally Scott*',
                            mentions: [deleter]
                        });
                    }

                } catch (error) {
                    console.log('Anti-delete error:', error.message);
                }
            }
        });

    } catch (error) {
        isStarting = false;

        console.error('BOT START ERROR:', error);

        if (reconnectTimer) clearTimeout(reconnectTimer);

        reconnectTimer = setTimeout(
            startScottHackerBot,
            5000
        );
    }
}

// START SERVER

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 VIPER SEC-BOT SERVER RUNNING ON PORT ${PORT}`);
    console.log('📊 Dashboard: /dashboard');

    startScottHackerBot();
});