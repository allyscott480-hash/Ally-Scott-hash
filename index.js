const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==========================================
// SCOTT BOT CONFIGURATION
// ==========================================

const settings = {
    botName: 'ALLY SCOTT - VIPER SEC-BOT',
    ownerNumber: '255602945578',

    antiLink: true,
    antiDelete: true,
    autoStatusLike: true,

    startTime: Date.now()
};

const messageStore = new Map();
const chatStore = new Map();

const MAX_CHATS = 100;
const MAX_MESSAGES_PER_CHAT = 100;
const MAX_STORED_MESSAGES = 3000;

let sock = null;
let authState = null;
let isStarting = false;
let reconnectTimer = null;

// ==========================================
// MESSAGE TEXT EXTRACTOR
// ==========================================

function extractMessageText(message) {
    let m = message;

    while (
        m?.ephemeralMessage?.message ||
        m?.viewOnceMessage?.message ||
        m?.viewOnceMessageV2?.message
    ) {
        m =
            m.ephemeralMessage?.message ||
            m.viewOnceMessage?.message ||
            m.viewOnceMessageV2?.message;
    }

    if (!m) return '';

    const text =
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.listResponseMessage?.title ||
        m.templateButtonReplyMessage?.displayText;

    if (text) return text;

    if (m.imageMessage) return '[IMAGE]';
    if (m.videoMessage) return '[VIDEO]';
    if (m.audioMessage) return '[AUDIO]';
    if (m.documentMessage) return '[DOCUMENT]';
    if (m.stickerMessage) return '[STICKER]';
    if (m.locationMessage) return '[LOCATION]';
    if (m.contactMessage) return '[CONTACT]';

    return '[OTHER MESSAGE]';
}

// ==========================================
// CHAT MONITOR
// ==========================================

function recordChatMessage(msg) {
    const jid = msg.key.remoteJid;

    if (!jid) return;

    if (
        jid === 'status@broadcast' ||
        jid.endsWith('@newsletter')
    ) {
        return;
    }

    if (
        !jid.endsWith('@s.whatsapp.net') &&
        !jid.endsWith('@g.us')
    ) {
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
                (jid.endsWith('@g.us')
                    ? 'WhatsApp Group'
                    : jid.split('@')[0]),
            messages: [],
            lastMessage: '',
            lastTime: 0
        });
    }

    const chat = chatStore.get(jid);

    if (msg.pushName && !jid.endsWith('@g.us')) {
        chat.name = msg.pushName;
    }

    if (chat.messages.some(m => m.id === id)) {
        return;
    }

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

        if (oldest) {
            chatStore.delete(oldest.jid);
        }
    }
}

// ==========================================
// ANTI-DELETE STORAGE
// ==========================================

function saveMessageForAntiDelete(msg) {
    if (!msg.key?.id || !msg.key?.remoteJid) return;

    const key =
        msg.key.remoteJid + ':' + msg.key.id;

    messageStore.set(key, msg);

    if (messageStore.size > MAX_STORED_MESSAGES) {
        const oldestKey =
            messageStore.keys().next().value;

        messageStore.delete(oldestKey);
    }
}

// ==========================================
// DASHBOARD SECURITY
// ==========================================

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
            const decoded = Buffer
                .from(parts[1], 'base64')
                .toString('utf8');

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

    return res.status(401).send(
        'Authentication required'
    );
}

// ==========================================
// WEB SERVER
// ==========================================

// Pairing homepage
app.get('/', (req, res) => {
    res.sendFile(
        path.join(__dirname, 'index.html')
    );
});

// Pairing API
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

            const code = await sock.requestPairingCode(phone);

            return res.json({
                success: true,
                code
            });
        }

        return res.status(409).json({
            error: 'Bot session is already active!'
        });

    } catch (err) {
        console.error('PAIRING ERROR:', err);

        return res.status(500).json({
            error: 'Unable to generate pairing code.'
        });
    }
});

// Private dashboard
app.get(
    '/dashboard',
    requireDashboardAuth,
    (req, res) => {
        res.setHeader('Cache-Control', 'no-store');

        res.sendFile(
            path.join(__dirname, 'dashboard.html')
        );
    }
);

// Dashboard chat API
app.get(
    '/api/chats',
    requireDashboardAuth,
    (req, res) => {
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
    }
);

// Bot status
app.get('/status', (req, res) => {
    res.json({
        bot: settings.botName,

        status: sock?.user
            ? 'ONLINE'
            : 'STARTING',

        dashboard: 'READ ONLY',

        totalChats: chatStore.size,

        features: {
            antiLink: settings.antiLink,
            antiDelete: settings.antiDelete,
            autoStatusLike: settings.autoStatusLike
        },

        uptime: Math.floor(
            (Date.now() - settings.startTime) / 1000
        )
    });
});

// ==========================================
// HELPER FUNCTIONS
// ==========================================

function formatRuntime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);

    return `${d}d ${h}h ${m}m ${s}s`;
}

function isOwnerMessage(msg) {
    const sender =
        msg.key.participant ||
        msg.key.remoteJid;

    const ownerJid =
        settings.ownerNumber + '@s.whatsapp.net';

    return Boolean(msg.key.fromMe) ||
        sender === ownerJid;
}

// ==========================================
// WHATSAPP BOT ENGINE
// ==========================================

async function startScottHackerBot() {
    if (isStarting) return;

    isStarting = true;

    try {
        const { state, saveCreds } =
            await useMultiFileAuthState('./session');

        authState = state;

        const { version } =
            await fetchLatestBaileysVersion();

        const logger = pino({
            level: 'silent'
        });

        sock = makeWASocket({
            version,

            logger,

            printQRInTerminal: false,

            auth: {
                creds: state.creds,

                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    logger
                )
            },

            generateHighQualityLinkPreview: true
        });

        sock.ev.on('creds.update', saveCreds);

        // ==================================
        // CONNECTION
        // ==================================

        sock.ev.on(
            'connection.update',
            async update => {
                const {
                    connection,
                    lastDisconnect
                } = update;

                if (connection === 'open') {
                    console.log(
                        '✅ ALLY SCOTT VIPER SEC-BOT ONLINE!'
                    );
                }

                if (connection === 'close') {
                    const statusCode =
                        lastDisconnect?.error?.output?.statusCode;

                    const shouldReconnect =
                        statusCode !== DisconnectReason.loggedOut;

                    console.log(
                        '❌ BOT DISCONNECTED'
                    );

                    sock = null;

                    if (shouldReconnect) {
                        console.log(
                            '♻️ Reconnecting...'
                        );

                        if (reconnectTimer) {
                            clearTimeout(reconnectTimer);
                        }

                        reconnectTimer = setTimeout(() => {
                            startScottHackerBot();
                        }, 5000);

                    } else {
                        console.log(
                            'Session logged out. Pair again to reconnect.'
                        );
                    }
                }
            }
        );

        isStarting = false;

        // ==================================
        // INCOMING MESSAGES
        // ==================================

        sock.ev.on(
            'messages.upsert',
            async chatUpdate => {

                for (const msg of chatUpdate.messages) {
                    try {
                        if (!msg.message) continue;

                        const from =
                            msg.key.remoteJid;

                        if (!from) continue;

                        // ==================================
                        // AUTO STATUS LIKE
                        // ==================================

                        if (from === 'status@broadcast') {

                            if (
                                settings.autoStatusLike &&
                                !msg.key.fromMe &&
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
                                            statusJidList: [
                                                msg.key.participant
                                            ]
                                        }
                                    );

                                    console.log(
                                        '❤️ Status liked automatically'
                                    );

                                } catch (error) {
                                    console.log(
                                        'Status like failed:',
                                        error.message
                                    );
                                }
                            }

                            continue;
                        }

                        // Ignore newsletters
                        if (from.endsWith('@newsletter')) {
                            continue;
                        }

                        // ==================================
                        // CHAT DASHBOARD
                        // ==================================

                        if (chatUpdate.type === 'notify') {
                            recordChatMessage(msg);
                        }

                        // ==================================
                        // ANTI-DELETE STORAGE
                        // ==================================

                        saveMessageForAntiDelete(msg);

                        // ==================================
                        // MESSAGE INFORMATION
                        // ==================================

                        const isGroup =
                            from.endsWith('@g.us');

                        const sender =
                            msg.key.participant || from;

                        const isOwner =
                            isOwnerMessage(msg);

                        const text = extractMessageText(
                            msg.message
                        ).trim();

                        const lowerText =
                            text.toLowerCase();

                        const firstWord =
                            lowerText.split(/\s+/)[0];

                        // ==================================
                        // ANTI-LINK
                        // ==================================

                        const containsLink =
                            /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/)/i
                                .test(text);

                        if (
                            isGroup &&
                            settings.antiLink &&
                            containsLink &&
                            !isOwner
                        ) {
                            try {
                                await sock.sendMessage(
                                    from,
                                    {
                                        delete: msg.key
                                    }
                                );

                                await sock.sendMessage(
                                    from,
                                    {
                                        text:
                                            `🛡️ *ANTI-LINK PROTECTION*\n\n` +
                                            `@${sender.split('@')[0]}, links are not allowed here.\n\n` +
                                            `*Powered by Ally Scott*`,
                                        mentions: [sender]
                                    }
                                );

                            } catch (error) {
                                console.log(
                                    'Anti-link error:',
                                    error.message
                                );
                            }

                            continue;
                        }

                        // ==================================
                        // OWNER COMMANDS
                        // ==================================

                        const commands = [
                            'menu',
                            'help',
                            'ping',
                            'system',
                            'runtime',
                            'antilink',
                            'antidelete',
                            'autolike'
                        ];

                        if (
                            commands.includes(firstWord) &&
                            !isOwner
                        ) {
                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '🚫 *ACCESS DENIED!*\n' +
                                        'This command belongs to Ally Scott.'
                                },
                                {
                                    quoted: msg
                                }
                            );

                            continue;
                        }

                        // ==================================
                        // MENU
                        // ==================================

                        if (
                            firstWord === 'menu' ||
                            firstWord === 'help'
                        ) {
                            const uptime = formatRuntime(
                                Math.floor(
                                    (Date.now() - settings.startTime) / 1000
                                )
                            );

                            const menuMsg = `
💻 *[ ${settings.botName} ]*
━━━━━━━━━━━━━━━━━━━━

🛡️ *SECURITY SYSTEM*

• Anti-Link: ${settings.antiLink ? 'ACTIVE ✅' : 'OFF ❌'}
• Anti-Delete: ${settings.antiDelete ? 'ACTIVE ✅' : 'OFF ❌'}
• Auto Status Like: ${settings.autoStatusLike ? 'ACTIVE ❤️' : 'OFF ❌'}

━━━━━━━━━━━━━━━━━━━━

⚙️ *BOT COMMANDS*

• menu
• ping
• system
• runtime

━━━━━━━━━━━━━━━━━━━━

🔧 *OWNER SETTINGS*

• antilink on
• antilink off

• antidelete on
• antidelete off

• autolike on
• autolike off

━━━━━━━━━━━━━━━━━━━━

🌐 *WEBSITE DASHBOARD*

• /dashboard
• READ ONLY CHAT MONITOR

⏱️ Uptime: ${uptime}

━━━━━━━━━━━━━━━━━━━━
*POWERED BY ALLY SCOTT*`;

                            await sock.sendMessage(
                                from,
                                {
                                    text: menuMsg
                                },
                                {
                                    quoted: msg
                                }
                            );
                        }

                        // ==================================
                        // PING
                        // ==================================

                        else if (firstWord === 'ping') {
                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '🏓 SCOTT BOT PONG!\n' +
                                        'SYSTEM ONLINE ✅'
                                },
                                {
                                    quoted: msg
                                }
                            );
                        }

                        // ==================================
                        // SYSTEM
                        // ==================================

                        else if (firstWord === 'system') {
                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        `🤖 ${settings.botName}\n\n` +
                                        `Status: ${sock?.user ? 'ONLINE' : 'STARTING'}\n` +
                                        `Dashboard: READ ONLY\n` +
                                        `Chats recorded: ${chatStore.size}\n\n` +
                                        `Anti-Link: ${settings.antiLink ? 'ON' : 'OFF'}\n` +
                                        `Anti-Delete: ${settings.antiDelete ? 'ON' : 'OFF'}\n` +
                                        `Auto Status Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}`
                                },
                                {
                                    quoted: msg
                                }
                            );
                        }

                        // ==================================
                        // RUNTIME
                        // ==================================

                        else if (firstWord === 'runtime') {
                            const uptime = formatRuntime(
                                Math.floor(
                                    (Date.now() - settings.startTime) / 1000
                                )
                            );

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        `⏱️ BOT RUNTIME\n\n${uptime}`
                                },
                                {
                                    quoted: msg
                                }
                            );
                        }

                        // ==================================
                        // ANTI-LINK SETTINGS
                        // ==================================

                        else if (
                            lowerText === 'antilink on'
                        ) {
                            settings.antiLink = true;

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '🛡️ Anti-Link Protection ENABLED'
                                }
                            );
                        }

                        else if (
                            lowerText === 'antilink off'
                        ) {
                            settings.antiLink = false;

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '❌ Anti-Link Protection DISABLED'
                                }
                            );
                        }

                        // ==================================
                        // ANTI-DELETE SETTINGS
                        // ==================================

                        else if (
                            lowerText === 'antidelete on'
                        ) {
                            settings.antiDelete = true;

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '👁️ Anti-Delete ENABLED'
                                }
                            );
                        }

                        else if (
                            lowerText === 'antidelete off'
                        ) {
                            settings.antiDelete = false;

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '❌ Anti-Delete DISABLED'
                                }
                            );
                        }

                        // ==================================
                        // AUTO STATUS LIKE SETTINGS
                        // ==================================

                        else if (
                            lowerText === 'autolike on'
                        ) {
                            settings.autoStatusLike = true;

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        '❤️ AUTO STATUS LIKE DISABLED'
                                }
                            );
                        }

                    } catch (error) {
                        console.error(
                            'MESSAGE ENGINE ERROR:',
                            error
                        );
                    }
                }
            }
        );

        // ==================================
        // ANTI-DELETE SYSTEM
        // ==================================

        sock.ev.on(
            'messages.update',
            async updates => {

                for (const update of updates) {
                    try {
                        const protocol =
                            update.update?.message?.protocolMessage ||
                            update.update?.protocolMessage;

                        if (
                            !protocol ||
                            protocol.type !== 0
                        ) {
                            continue;
                        }

                        const deletedKey =
                            protocol.key;

                        if (!deletedKey?.id) continue;

                        const storageKey =
                            deletedKey.remoteJid +
                            ':' +
                            deletedKey.id;

                        const originalMsg =
                            messageStore.get(storageKey);

                        if (
                            originalMsg &&
                            settings.antiDelete
                        ) {
                            const from =
                                deletedKey.remoteJid;

                            const deleter =
                                update.key?.participant ||
                                deletedKey.participant ||
                                from;

                            const deletedText =
                                extractMessageText(
                                    originalMsg.message
                                ) || '[Message / Media]';

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        `👁️ *DELETED MESSAGE RECOVERED*\n\n` +
                                        `👤 Sender: @${deleter.split('@')[0]}\n\n` +
                                        `🗑️ Message:\n${deletedText}\n\n` +
                                        `*Powered by Ally Scott*`,
                                    mentions: [deleter]
                                }
                            );
                        }

                    } catch (error) {
                        console.log(
                            'Anti-delete error:',
                            error.message
                        );
                    }
                }
            }
        );

    } catch (error) {
        isStarting = false;

        console.error(
            'BOT START ERROR:',
            error
        );

        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
        }

        reconnectTimer = setTimeout(
            startScottHackerBot,
            5000
        );
    }
}

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, '0.0.0.0', () => {
    console.log(
        `🌐 SCOTT BOT SERVER RUNNING ON PORT ${PORT}`
    );

    console.log(
        '📊 Dashboard: /dashboard'
    );

    startScottHackerBot();
});