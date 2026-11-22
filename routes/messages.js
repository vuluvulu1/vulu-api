const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Message = require('../models/Message');
const MessageKey = require('../models/MessageKey');
const { requireAuth } = require('../middleware/auth');
const { createCounter } = require('../middleware/rateLimit');
const notify = require('../lib/notify');

/**
 * Uçtan uca şifreli direkt mesajlar. Şifreleme ve çözme yalnızca launcher'da yapılır; burada içerik okunamaz.
 * Sunucu: açık anahtarları dağıtır, gizli anahtarların şifreli yedeğini tutar, şifreli mesajları iletir.
 */
const router = express.Router();
router.use(requireAuth);

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const NAME = /^[A-Za-z0-9_]{3,16}$/;
const MAX_CIPHER = 12 * 1024;                  // ~8 KB metin (base64 + etiket)
const sendLimit = createCounter({ windowMs: 60 * 1000, max: 30 });
const MAX_MEDIA = 8 * 1024 * 1024 + 64;        // şifreli resim (8 MB + etiket)
const mediaLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 60 });
const MEDIA_BUCKET = 'dmmedia';
const mediaBucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: MEDIA_BUCKET });

const b64 = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max && B64.test(v);
const keyIdOf = publicKey => crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16);

function validPublicKey(spki) {
    try {
        const key = crypto.createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
        return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
    } catch { return false; }
}

const toClient = m => ({
    id: String(m._id), from: m.from, to: m.to, cipher: m.cipher, nonce: m.nonce, salt: m.salt,
    senderKeyId: m.senderKeyId, recipientKeyId: m.recipientKeyId, createdAt: m.createdAt, readAt: m.readAt,
});

// ── Anahtarlar ────────────────────────────────────────────────────────
// GET /messages/keys/me — kendi açık anahtarım ve şifreli yedeğim (yoksa 404)
router.get('/keys/me', async (req, res) => {
    const key = await MessageKey.findOne({ username: req.user.username }).lean();
    if (!key) return res.status(404).json({ error: 'Anahtar yok.' });
    res.json({ publicKey: key.publicKey, keyId: key.keyId, backup: key.backup, updatedAt: key.updatedAt });
});

// PUT /messages/keys/me { publicKey, backup: { cipher, nonce, salt, iterations } }
// İlk kurulumda, şifre değişince (yedek yeni şifreyle) ya da yeni anahtar üretilince çağrılır.
router.put('/keys/me', async (req, res) => {
    const { publicKey, backup } = req.body || {};
    if (!b64(publicKey, 80, 200) || !validPublicKey(publicKey)) return res.status(400).json({ error: 'Açık anahtar geçersiz.' });
    if (!backup || !b64(backup.cipher, 40, 1000) || !b64(backup.nonce, 16, 16) || !b64(backup.salt, 24, 44)
        || !Number.isInteger(backup.iterations) || backup.iterations < 100000 || backup.iterations > 5000000)
        return res.status(400).json({ error: 'Anahtar yedeği geçersiz.' });
    const keyId = keyIdOf(publicKey);
    await MessageKey.updateOne({ username: req.user.username },
        { $set: { publicKey, keyId, backup: { cipher: backup.cipher, nonce: backup.nonce, salt: backup.salt, iterations: backup.iterations }, updatedAt: new Date() } },
        { upsert: true });
    res.json({ keyId });
});

// GET /messages/keys/:username — bir kullanıcının açık anahtarı
router.get('/keys/:username', async (req, res) => {
    if (!NAME.test(req.params.username)) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    const key = await MessageKey.findOne({ username: req.params.username }).lean();
    if (!key) return res.status(404).json({ error: 'Bu kullanıcı henüz mesajlaşmayı kullanmadı.' });
    res.json({ username: key.username, publicKey: key.publicKey, keyId: key.keyId, updatedAt: key.updatedAt });
});

// ── Mesajlar ──────────────────────────────────────────────────────────
// POST /messages { to, cipher, nonce, salt, senderKeyId, recipientKeyId }
router.post('/', async (req, res) => {
    const b = req.body || {};
    if (sendLimit.hit(req.user.username)) return res.status(429).json({ error: 'Çok hızlı mesaj gönderiyorsun, biraz bekle.' });
    if (typeof b.to !== 'string' || !NAME.test(b.to)) return res.status(400).json({ error: 'Alıcı geçersiz.' });
    if (b.to === req.user.username) return res.status(400).json({ error: 'Kendine mesaj gönderemezsin.' });
    if (!b64(b.cipher, 24, MAX_CIPHER) || !b64(b.nonce, 16, 16) || !b64(b.salt, 24, 24)
        || typeof b.senderKeyId !== 'string' || !/^[0-9a-f]{16}$/.test(b.senderKeyId)
        || typeof b.recipientKeyId !== 'string' || !/^[0-9a-f]{16}$/.test(b.recipientKeyId))
        return res.status(400).json({ error: 'Mesaj geçersiz.' });

    const [recipient, myKey, theirKey] = await Promise.all([
        User.findOne({ username: b.to, isActive: { $ne: false } }).select('username').lean(),
        MessageKey.findOne({ username: req.user.username }).select('keyId').lean(),
        MessageKey.findOne({ username: b.to }).select('keyId').lean(),
    ]);
    if (!recipient) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    // Eski bir anahtarla şifrelenmiş mesaj kabul edilmez: launcher güncel anahtarı alıp yeniden şifreler
    if (!myKey || myKey.keyId !== b.senderKeyId || !theirKey || theirKey.keyId !== b.recipientKeyId)
        return res.status(409).json({ error: 'Anahtarlar değişmiş; mesaj yeniden şifrelenmeli.', code: 'KEY_CHANGED' });

    const message = await Message.create({
        from: req.user.username, to: recipient.username, cipher: b.cipher, nonce: b.nonce, salt: b.salt,
        senderKeyId: b.senderKeyId, recipientKeyId: b.recipientKeyId,
    });
    res.status(201).json(toClient(message));
    notify.messageReceived(recipient.username, req.user.username);
});

// GET /messages/conversations — kiminle yazışıldığı, son mesaj zamanı, okunmamış sayısı
router.get('/conversations', async (req, res) => {
    const me = req.user.username;
    const rows = await Message.aggregate([
        { $match: { $or: [{ from: me }, { to: me }] } },
        { $project: { peer: { $cond: [{ $eq: ['$from', me] }, '$to', '$from'] }, createdAt: 1, unread: { $and: [{ $eq: ['$to', me] }, { $eq: ['$readAt', null] }] } } },
        { $group: { _id: '$peer', lastAt: { $max: '$createdAt' }, unread: { $sum: { $cond: ['$unread', 1, 0] } } } },
        { $sort: { lastAt: -1 } },
        { $limit: 100 },
    ]);
    res.json(rows.map(r => ({ username: r._id, lastAt: r.lastAt, unread: r.unread })));
});

// GET /messages/with/:username?before=<ISO>&limit=50 — bir kişiyle yazışma, yeniden eskiye
router.get('/with/:username', async (req, res) => {
    if (!NAME.test(req.params.username)) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    const me = req.user.username, peer = req.params.username;
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const filter = { $or: [{ from: me, to: peer }, { from: peer, to: me }] };
    const before = typeof req.query.before === 'string' ? new Date(req.query.before) : null;
    if (before && !isNaN(before)) filter.createdAt = { $lt: before };
    const messages = await Message.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json(messages.map(toClient));
});

// GET /messages/updates?since=<ISO> — bana gelen yeni mesajlar ve okunmamış toplamı (launcher birkaç saniyede bir sorar)
router.get('/updates', async (req, res) => {
    const me = req.user.username;
    const now = new Date();   // sorgudan önce alınır; sorgu sırasında gelen mesaj bir sonraki yoklamada kaçmasın
    const since = typeof req.query.since === 'string' ? new Date(req.query.since) : null;
    const filter = { to: me };
    if (since && !isNaN(since)) filter.createdAt = { $gt: since, $lte: now };
    else filter.createdAt = { $gt: new Date(now - 60 * 1000), $lte: now };
    // Okundu bilgisi: gönderdiğim mesajlardan arada okunanlar, kişi başına okunan en yeni mesajın zamanı
    const readSince = since && !isNaN(since) ? since : new Date(now - 60 * 1000);
    const [messages, unread, reads] = await Promise.all([
        Message.find(filter).sort({ createdAt: 1 }).limit(100).lean(),
        Message.countDocuments({ to: me, readAt: null }),
        Message.aggregate([
            { $match: { from: me, readAt: { $gt: readSince, $lte: now } } },
            { $group: { _id: '$to', upTo: { $max: '$createdAt' } } },
        ]),
    ]);
    res.json({ messages: messages.map(toClient), unread, now, reads: reads.map(r => ({ peer: r._id, upTo: r.upTo })) });
});

// POST /messages/with/:username/read — bu kişiden gelenler okundu
router.post('/with/:username/read', async (req, res) => {
    if (!NAME.test(req.params.username)) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    const result = await Message.updateMany({ from: req.params.username, to: req.user.username, readAt: null }, { $set: { readAt: new Date() } });
    res.json({ updated: result.modifiedCount });
    if (result.modifiedCount) notify.messagesRead(req.user.username, req.params.username);
});

// ── Şifreli resimler ──────────────────────────────────────────────────
// POST /messages/media?to=<kullanıcı> (gövde: şifreli bayt) — resim launcher'da rastgele bir anahtarla şifrelenir; anahtar
// mesajın şifreli içeriğindedir, burada yalnızca okunamayan baytlar durur. Yalnızca gönderen ve alıcı indirebilir.
router.post('/media', express.raw({ type: 'application/octet-stream', limit: MAX_MEDIA }), async (req, res) => {
    const to = typeof req.query.to === 'string' ? req.query.to : '';
    if (!NAME.test(to) || to === req.user.username) return res.status(400).json({ error: 'Alıcı geçersiz.' });
    if (!Buffer.isBuffer(req.body) || req.body.length < 32) return res.status(400).json({ error: 'Dosya boş.' });
    if (mediaLimit.hit(req.user.username)) return res.status(429).json({ error: 'Kısa sürede çok fazla resim gönderdin, biraz bekle.' });
    if (!await User.exists({ username: to, isActive: { $ne: false } })) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    const upload = mediaBucket().openUploadStream('dm', { metadata: { from: req.user.username, to, createdAt: new Date() } });
    upload.end(req.body);
    upload.on('finish', () => res.status(201).json({ id: String(upload.id), size: req.body.length }));
    upload.on('error', () => res.status(500).json({ error: 'Resim kaydedilemedi.' }));
});

// GET /messages/media/:id — şifreli resim (yalnızca gönderen ya da alıcı)
router.get('/media/:id', async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Resim bulunamadı.' });
    const id = new mongoose.Types.ObjectId(req.params.id);
    const file = await mongoose.connection.db.collection(MEDIA_BUCKET + '.files').findOne({ _id: id });
    const me = req.user.username;
    if (!file || (file.metadata?.from !== me && file.metadata?.to !== me)) return res.status(404).json({ error: 'Resim bulunamadı.' });
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': file.length, 'Cache-Control': 'private, max-age=31536000' });
    mediaBucket().openDownloadStream(id).on('error', () => res.end()).pipe(res);
});

// Bir yıldan eski resimler silinir (mesajlar da bir yılda siliniyor)
setInterval(async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
        const old = await mongoose.connection.db.collection(MEDIA_BUCKET + '.files')
            .find({ 'metadata.createdAt': { $lt: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000) } }).project({ _id: 1 }).limit(500).toArray();
        for (const f of old) await mediaBucket().delete(f._id).catch(() => { });
    } catch (err) { console.error('Eski mesaj resimleri silinemedi:', err.message); }
}, 6 * 60 * 60 * 1000).unref();

// DELETE /messages/:id — kendi gönderdiğim mesajı herkesten sil
router.delete('/:id', async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Mesaj bulunamadı.' });
    const result = await Message.deleteOne({ _id: req.params.id, from: req.user.username });
    if (!result.deletedCount) return res.status(404).json({ error: 'Mesaj bulunamadı.' });
    res.json({ success: true });
});

module.exports = router;
