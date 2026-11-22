// Oyun içi sohbet köprüsü: VDS'teki Minecraft sunucusunun sohbeti launcher'ın Sunucular sekmesinde görünür, launcher'dan
// yazılan mesajlar oyuna düşer.
//   Okuma: sunucunun logs/latest.log dosyası saniyede bir okunur; sohbet, giriş ve çıkış satırları ayıklanıp son 200'ü
//          bellekte tutulur. (Dosya döndürülünce baştan okunur.)
//   Geçmiş: her satır veritabanına da yazılır (ChatMessage, 90 gün); API yeniden başlayınca son 200 satır oradan
//          yüklenir ve günlük o andan okunmaya devam eder (eski satırlar ikinci kez eklenmez). Daha eskisi `before` ile.
//   Yazma: RCON ile `tellraw @a` — "[Launcher] ad: mesaj". RCON şifresi sunucunun server.properties dosyasından okunur.
//
// Ayarlar (.env):
//   MC_CHAT_INSTANCE  sunucunun klasörü (ör. /srv/vulu-panel/instances/vulu-resmi); yoksa özellik kapalıdır
//   MC_CHAT_ADDRESS   bu klasörün hangi sunucu kartına ait olduğu (varsayılan vuluvulu.com.tr)
const fs = require('fs');
const net = require('net');
const path = require('path');
const mongoose = require('mongoose');
const ChatMessage = require('../models/ChatMessage');

const INSTANCE = process.env.MC_CHAT_INSTANCE || '';
const ADDRESS = (process.env.MC_CHAT_ADDRESS || 'vuluvulu.com.tr').toLowerCase();
const MAX = 200;

const messages = [];
let seq = 0;
let offset = -1;      // -1: henüz okunmadı (açılışta son 64 KB okunur)
let partial = '';
let timer = null;

const enabled = () => !!INSTANCE;

/** Bu sunucu kartının sohbeti var mı (adres eşleşiyorsa; port 25565 yazılmış da olsa). */
function servesAddress(address) {
    if (!enabled() || typeof address !== 'string') return false;
    const a = address.toLowerCase().replace(/:25565$/, '');
    return a === ADDRESS;
}

const joinListeners = [];
/** Oyuncu sunucuya girince çağrılır (ör. oyunda seviye öneki). */
function onJoin(fn) { joinListeners.push(fn); }

const persisting = () => mongoose.connection.readyState === 1;

function push(entry) {
    const row = { seq: ++seq, at: new Date().toISOString(), ...entry };
    messages.push(row);
    if (messages.length > MAX) messages.splice(0, messages.length - MAX);
    if (persisting()) ChatMessage.create(row).catch(err => console.error('Sohbet satırı kaydedilemedi:', err.message));
}

// Açılışta veritabanındaki son satırlar belleğe alınır; sayaç kaldığı yerden sürer
let loaded = null;
function load() {
    if (loaded) return loaded;
    if (!persisting()) return Promise.resolve();   // veritabanı bağlanınca (progress.start) yüklenir
    loaded = (async () => {
        try {
            const rows = await ChatMessage.find().sort({ seq: -1 }).limit(MAX).lean();
            if (rows.length === 0) return;
            rows.reverse();
            messages.splice(0, messages.length, ...rows.map(r => ({ seq: r.seq, at: new Date(r.at).toISOString(), kind: r.kind, name: r.name, text: r.text })));
            seq = Math.max(seq, rows[rows.length - 1].seq);
            // Günlüğün eski kısmı zaten kayıtlı: o andan sonrası okunur
            try { offset = fs.statSync(path.join(INSTANCE, 'logs', 'latest.log')).size; } catch { /* dosya yoksa baştan */ }
        } catch (err) { console.error('Sohbet geçmişi yüklenemedi:', err.message); }
    })();
    return loaded;
}

// [19:29:01] [Server thread/INFO]: <ad> mesaj   (Forge/NeoForge: [Server thread/INFO] [minecraft/MinecraftServer]: ...)
const PREFIX = /^\[\d\d:\d\d:\d\d\] \[Server thread\/INFO\](?: \[[^\]]*\])?: (.*)$/;
// Takım öneki olan oyuncular (oyunda seviye görünümü: "<[Sv 12] ad> mesaj") da tanınır: ad, ">"den önceki son kelime
const CHAT = /^(?:\[Not Secure\] )?<(?:[^<>]*\s)?([A-Za-z0-9_]{1,16})> (.*)$/;
const JOIN = /^(?:.*\s)?([A-Za-z0-9_]{1,16}) joined the game$/;
const LEAVE = /^(?:.*\s)?([A-Za-z0-9_]{1,16}) left the game$/;
const SAY = /^\[(?:Server|Rcon)\] (.*)$/;

function parse(line) {
    const m = PREFIX.exec(line);
    if (!m) return;
    const body = m[1].replace(/§./g, '');
    let x;
    if ((x = CHAT.exec(body))) push({ kind: 'chat', name: x[1], text: x[2].slice(0, 256) });
    else if ((x = JOIN.exec(body))) { push({ kind: 'join', name: x[1], text: '' }); for (const fn of joinListeners) fn(x[1]); }
    else if ((x = LEAVE.exec(body))) push({ kind: 'leave', name: x[1], text: '' });
    else if ((x = SAY.exec(body))) push({ kind: 'server', name: '', text: x[1].slice(0, 256) });
}

function readNew() {
    const file = path.join(INSTANCE, 'logs', 'latest.log');
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    if (offset < 0) offset = Math.max(0, stat.size - 64 * 1024);
    if (stat.size < offset) { offset = 0; partial = ''; }   // dosya döndürüldü (sunucu yeniden başladı)
    if (stat.size === offset) return;
    const length = Math.min(stat.size - offset, 1024 * 1024);
    const buf = Buffer.alloc(length);
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        fs.readSync(fd, buf, 0, length, offset);
    } catch { return; } finally { if (fd !== undefined) fs.closeSync(fd); }
    offset += length;
    const text = partial + buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    partial = lines.pop();
    for (const line of lines) parse(line);
}

async function start() {
    if (!enabled()) return;
    await load();
    if (timer) return;
    try { readNew(); } catch (err) { console.error('Oyun sohbeti okunamadı:', err.message); }
    timer = setInterval(() => { try { readNew(); } catch (err) { console.error('Oyun sohbeti okunamadı:', err.message); } }, 1000);
    timer.unref();
}

/** after: son görülen seq. Açılışta (after yok) son 100 mesaj; `more` daha eskisi var mı. */
async function since(after) {
    await start();
    const n = Number(after);
    const list = Number.isFinite(n) && n > 0 ? messages.filter(m => m.seq > n) : messages.slice(-100);
    return { messages: list, seq, more: n > 0 ? undefined : await hasBefore(list[0]?.seq) };
}

/** before: elde olan en eski seq; ondan önceki 50 satır (veritabanından, eskiden yeniye). */
async function before(beforeSeq) {
    await start();
    const n = Number(beforeSeq);
    if (!Number.isFinite(n) || n <= 1 || !persisting()) return { messages: [], seq, more: false };
    const rows = await ChatMessage.find({ seq: { $lt: n } }).sort({ seq: -1 }).limit(50).lean();
    rows.reverse();
    const list = rows.map(r => ({ seq: r.seq, at: new Date(r.at).toISOString(), kind: r.kind, name: r.name, text: r.text }));
    return { messages: list, seq, more: await hasBefore(list[0]?.seq) };
}

async function hasBefore(oldest) {
    if (!oldest || !persisting()) return false;
    try { return !!(await ChatMessage.exists({ seq: { $lt: oldest } })); } catch { return false; }
}

// ── RCON ──────────────────────────────────────────────────────────────────
function rconSettings() {
    const props = fs.readFileSync(path.join(INSTANCE, 'server.properties'), 'utf8');
    const get = key => (new RegExp('^' + key.replace('.', '\\.') + '=(.*)$', 'm').exec(props) || [])[1]?.trim();
    if (get('enable-rcon') !== 'true') throw new Error('Sunucuda RCON kapalı.');
    return { port: Number(get('rcon.port')) || 25575, password: get('rcon.password') || '' };
}

function packet(id, type, body) {
    const payload = Buffer.from(body, 'utf8');
    const buf = Buffer.alloc(14 + payload.length);
    buf.writeInt32LE(10 + payload.length, 0);
    buf.writeInt32LE(id, 4);
    buf.writeInt32LE(type, 8);
    payload.copy(buf, 12);
    return buf;   // son iki bayt zaten 0
}

/** Tek komut: bağlan, kimlik doğrula, komutu gönder, kapat. */
function rcon(command) {
    const { port, password } = rconSettings();
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        let data = Buffer.alloc(0), authed = false;
        const done = (err, value) => { socket.destroy(); err ? reject(err) : resolve(value); };
        socket.setTimeout(5000, () => done(new Error('Oyun sunucusu cevap vermedi.')));
        socket.on('error', () => done(new Error('Oyun sunucusuna bağlanılamadı (kapalı olabilir).')));
        socket.on('connect', () => socket.write(packet(1, 3, password)));
        socket.on('data', chunk => {
            data = Buffer.concat([data, chunk]);
            while (data.length >= 4) {
                const len = data.readInt32LE(0);
                if (data.length < 4 + len) return;
                const id = data.readInt32LE(4);
                const body = data.toString('utf8', 12, 4 + len - 2);
                data = data.subarray(4 + len);
                if (!authed) {
                    if (id === -1) return done(new Error('RCON şifresi yanlış.'));
                    authed = true;
                    socket.write(packet(2, 2, command));
                } else return done(null, body);
            }
        });
    });
}

/** Launcher'dan gelen mesaj oyunda herkese: [Launcher] ad: mesaj. */
async function send(username, text) {
    const clean = String(text).replace(/§./g, '').replace(/[\u0000-\u001f\u007f§]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!clean) throw new Error('Boş mesaj gönderilemez.');
    const components = ['',
        { text: '[Launcher] ', color: 'gold' },
        { text: username, color: 'yellow' },
        { text: ': ', color: 'gray' },
        { text: clean, color: 'white' }];
    await rcon('tellraw @a ' + JSON.stringify(components));
    push({ kind: 'launcher', name: username, text: clean });
    return messages[messages.length - 1];
}

module.exports = { enabled, servesAddress, since, before, send, start, rcon, onJoin, parse, messages: () => messages };
