const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const fetch = require('node-fetch');

const app = express();
const PORT = 3830;
const DB_FILE = './db.json';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.static(__dirname));

const secret = JSON.parse(fs.readFileSync('./secret.json', 'utf8'));
const API_KEY = secret.p1 + secret.p2;
const BASE_URL = secret.base_url.replace(/\/$/, '');

let db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : { users: {} };
function saveDB() {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function cleanupInactiveUsers() {
    const now = Date.now();
    let changed = false;
    for (const [login, user] of Object.entries(db.users)) {
        if (now - (user.lastSeen || 0) > THIRTY_DAYS_MS) {
            delete db.users[login];
            changed = true;
        }
    }
    if (changed) saveDB();
}
setInterval(cleanupInactiveUsers, 60 * 60 * 1000);
cleanupInactiveUsers();

const MAX_CHAT_LIMIT = 35;

function hashPass(pass) {
    return crypto.createHash('sha256').update(pass).digest('hex');
}

function authMiddleware(req, res, next) {
    const token = req.headers['x-token'] || req.body?.token || req.query?.token;
    if (!token) {
        return res.status(401).json({ error: 'Токен не передан' });
    }

    const entry = Object.entries(db.users).find(([, u]) => u.token === token);
    if (!entry) {
        return res.status(401).json({ error: 'Недействительный токен' });
    }

    const [login, user] = entry;
    user.lastSeen = Date.now();
    if (!user.chats) user.chats = [];

    const today = new Date().toISOString().split('T').at(0);
    if (!user.limits || user.limits.date !== today) {
        user.limits = { date: today, chat: 0 };
    }
    saveDB();
    req.userLogin = login;
    req.user = user;
    next();
}

// Мгновенная регистрация со входом по токену
app.post('/api/register', (req, res) => {
    const { login, password } = req.body;
    if (!login || !password || login.trim().length < 3 || password.trim().length < 4) {
        return res.status(400).json({ error: 'Логин от 3 символов, пароль от 4.' });
    }
    const cleanLogin = login.trim();
    if (db.users[cleanLogin]) {
        return res.status(400).json({ error: 'Этот логин уже занят.' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const today = new Date().toISOString().split('T').at(0);
    db.users[cleanLogin] = {
        password: hashPass(password.trim()),
        token,
        lastSeen: Date.now(),
        limits: { date: today, chat: 0 },
        chats: []
    };
    saveDB();
    res.json({ login: cleanLogin, token });
});

// Вход с выдачей токена
app.post('/api/login', (req, res) => {
    const { login, password } = req.body;
    const cleanLogin = (login || '').trim();
    const user = db.users[cleanLogin];
    if (!user || user.password !== hashPass((password || '').trim())) {
        return res.status(400).json({ error: 'Неверный логин или пароль.' });
    }
    user.lastSeen = Date.now();
    if (!user.token) user.token = crypto.randomBytes(24).toString('hex');
    saveDB();
    res.json({ login: cleanLogin, token: user.token });
});

app.get('/api/state', authMiddleware, (req, res) => {
    res.json({
        login: req.userLogin,
        remaining: MAX_CHAT_LIMIT - req.user.limits.chat,
        chats: req.user.chats
    });
});

app.post('/api/chat', authMiddleware, async (req, res) => {
    const { message, chatId } = req.body;
    if (!message || !message.trim()) {
        return res.status(400).json({ error: 'Пустое сообщение.' });
    }
    if (req.user.limits.chat >= MAX_CHAT_LIMIT) {
        return res.status(429).json({ error: `Лимит сообщений (${MAX_CHAT_LIMIT}/день) исчерпан.` });
    }

    let chat = req.user.chats.find(c => c.id === chatId);
    if (!chat) {
        chat = {
            id: 'chat_' + Date.now(),
            title: message.slice(0, 28) + (message.length > 28 ? '...' : ''),
            messages: [],
            updatedAt: Date.now()
        };
        req.user.chats.unshift(chat);
    }

    chat.messages.push({ role: 'user', content: message });
    chat.updatedAt = Date.now();

    try {
        const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: secret.chat_model || 'anthropic/claude-fable-5.2',
                messages: [
                    { role: 'system', content: secret.system_prompt || 'Ты — StardL GPT.' },
                    ...chat.messages.slice(-10)
                ]
            })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error?.message || JSON.stringify(data));

        const firstChoice = Array.isArray(data.choices) ? data.choices.at(0) : null;
        const reply = firstChoice?.message?.content || 'Нет ответа от модели.';

        req.user.limits.chat += 1;
        chat.messages.push({ role: 'assistant', content: reply });
        saveDB();

        res.json({
            reply,
            chatId: chat.id,
            chats: req.user.chats,
            remaining: MAX_CHAT_LIMIT - req.user.limits.chat
        });
    } catch (err) {
        chat.messages.pop();
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/chat/delete', authMiddleware, (req, res) => {
    const { chatId } = req.body;
    req.user.chats = req.user.chats.filter(c => c.id !== chatId);
    saveDB();
    res.json({ chats: req.user.chats });
});

app.listen(PORT, '0.0.0.0', () => console.log(`StardL GPT Server запущен на порту ${PORT}`));
