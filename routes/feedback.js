const express = require('express');
const mongoose = require('mongoose');
const Feedback = require('../models/Feedback');
const Pack = require('../models/Pack');
const { canSeePack, visiblePacksQuery } = require('../lib/access');
const User = require('../models/User');
const { requireAuth } = require('../middleware/auth');
const { createCounter } = require('../middleware/rateLimit');

const router = express.Router();

// ── Ekler ──────────────────────────────────────────────────────────────
// Resim (PNG/JPG/WEBP/GIF) ya da günlük dosyası (.txt/.log), en çok 5 MB; bir yazıya en çok 4 tane.
const FILE_BUCKET = 'feedbackfiles';
const MAX_FILE = 5 * 1024 * 1024;
const MAX_ATTACH = 4;
const fileLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 30 });
const fileBucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: FILE_BUCKET });

/** Dosyanın türü içeriğinden anlaşılır (uzantıya güvenilmez); izin verilmeyen türde null. */
function sniff(buf, name) {
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
    if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
    if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buf.length > 6 && buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
    if (/\.(txt|log)$/i.test(name)) {
        // Düz metin: NUL baytı yok
        if (buf.subarray(0, Math.min(buf.length, 65536)).includes(0)) return null;
        return 'text/plain';
    }
    return null;
}

/** Gönderilen ek kimlikleri: yükleyen bu kullanıcı olmalı. */
async function ownAttachments(ids, user) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    if (ids.length > MAX_ATTACH) throw Object.assign(new Error(`En fazla ${MAX_ATTACH} dosya eklenebilir.`), { status: 400 });
    const objectIds = ids.filter(id => mongoose.isValidObjectId(id)).map(id => new mongoose.Types.ObjectId(String(id)));
    const files = await mongoose.connection.db.collection(FILE_BUCKET + '.files').find({ _id: { $in: objectIds }, 'metadata.uploader': String(user._id) }).toArray();
    if (files.length !== ids.length) throw Object.assign(new Error('Eklenen dosya bulunamadı; yeniden ekle.'), { status: 400 });
    return files.map(f => ({ id: f._id, name: f.metadata?.name || 'dosya', mime: f.metadata?.mime || '', size: f.length }));
}

// POST /feedback/attachments?name=<dosya adı> (gövde: dosyanın baytları) — yüklenir, kimliği yazıya eklenir
router.post('/attachments', requireAuth, express.raw({ type: 'application/octet-stream', limit: MAX_FILE }), async (req, res) => {
    const name = String(req.query.name || 'dosya').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Dosya boş.' });
    const mime = sniff(req.body, name);
    if (!mime) return res.status(400).json({ error: 'Yalnızca resim (PNG, JPG, WEBP, GIF) ya da günlük dosyası (.txt, .log) eklenebilir.' });
    if (fileLimit.hit(req.user.username)) return res.status(429).json({ error: 'Kısa sürede çok fazla dosya ekledin, biraz bekle.' });
    const upload = fileBucket().openUploadStream(name, { metadata: { uploader: String(req.user._id), name, mime, createdAt: new Date() } });
    upload.end(req.body);
    upload.on('finish', () => res.status(201).json({ id: String(upload.id), name, mime, size: req.body.length }));
    upload.on('error', () => res.status(500).json({ error: 'Dosya kaydedilemedi.' }));
});

// GET /feedback/attachments/:id — ekin kendisi (geri bildirimler herkese açık olduğu gibi ekler de giriş yapan herkese)
router.get('/attachments/:id', requireAuth, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Dosya bulunamadı.' });
    const id = new mongoose.Types.ObjectId(req.params.id);
    const file = await mongoose.connection.db.collection(FILE_BUCKET + '.files').findOne({ _id: id });
    if (!file) return res.status(404).json({ error: 'Dosya bulunamadı.' });
    // Ek, yazısını görebilen herkese açık: rol kısıtlı paketin yazısıysa o paketi görebilenlere; henüz bir yazıya
    // eklenmemişse yalnızca yükleyene ve adminlere
    const owner = await Feedback.findOne({ 'attachments.id': id }).select('pack').lean();
    const uploader = file.metadata?.uploader === String(req.user._id);
    if (!owner && !uploader && !req.user.isAdmin) return res.status(404).json({ error: 'Dosya bulunamadı.' });
    if (owner && mongoose.isValidObjectId(owner.pack) && !canSeePack(req.user, await Pack.findById(owner.pack).select('roles author mirrorAll').lean()))
        return res.status(404).json({ error: 'Dosya bulunamadı.' });
    const mime = file.metadata?.mime || 'application/octet-stream';
    res.set({
        'Content-Type': mime,
        'Content-Length': file.length,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${mime.startsWith('image/') ? 'inline' : 'attachment'}; filename="${encodeURIComponent(file.metadata?.name || 'dosya')}"`,
        'Cache-Control': 'private, max-age=86400',
    });
    fileBucket().openDownloadStream(id).on('error', () => res.end()).pipe(res);
});

async function deleteFiles(item) {
    for (const a of item.attachments || []) await fileBucket().delete(a.id).catch(() => { });
}

const GENERAL = 'general';          // pakete bağlı olmayan paket istekleri
const LAUNCHER = 'launcher';        // launcher'ın kendisi hakkında: hata ve öneri
const KINDS = { packs: ['feedback', 'request'], launcher: ['bug', 'idea'] };
const MAX_TEXT = 1000;
const MAX_REPLY = 500;
const POST_INTERVAL_MS = 15 * 1000; // aynı kullanıcı arka arkaya gönderemez
const MAX_OPEN_PER_USER = 30;

/** ?pack= değerini filtreye çevirir; geçersizse null. (area alanı olmayan eski kayıtlar paketlere aittir.) */
function packFilter(value) {
    if (value === LAUNCHER) return { pack: null, area: LAUNCHER };
    if (!value || value === GENERAL) return { pack: null, area: { $ne: LAUNCHER } };
    if (!mongoose.isValidObjectId(value)) return null;
    return { pack: new mongoose.Types.ObjectId(String(value)) };
}

function toClient(item, user, avatars) {
    return {
        id: String(item._id),
        pack: item.area === LAUNCHER ? LAUNCHER : item.pack ? String(item.pack) : GENERAL,
        kind: item.kind,
        ...(user.isAdmin && item.meta ? { meta: { version: item.meta.version || '', platform: item.meta.platform || '' } } : {}),
        text: item.text,
        author: item.author,
        authorAvatarVersion: avatars.get(item.author) || 0,
        status: item.status,
        reply: item.reply || '',
        repliedBy: item.repliedBy || '',
        attachments: (item.attachments || []).map(a => ({ id: String(a.id), name: a.name, mime: a.mime, size: a.size })),
        messages: (item.messages || []).map(m => ({ id: String(m._id), author: m.author, admin: !!m.admin, text: m.text, at: m.at })),
        canReply: String(item.authorId) === String(user._id) || !!user.isAdmin,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        mine: String(item.authorId) === String(user._id),
        canDelete: String(item.authorId) === String(user._id) || !!user.isAdmin,
    };
}

async function avatarVersions(items) {
    const names = [...new Set(items.map(i => i.author))];
    const users = await User.find({ username: { $in: names } }).select('username avatarVersion').lean();
    return new Map(users.map(u => [u.username, u.avatarVersion || 0]));
}

// GET /feedback/counts — paket başına açık geri bildirim sayısı (kartlardaki rozet için)
router.get('/counts', requireAuth, async (req, res) => {
    // Görülemeyen paketlerin sayısı verilmez
    const visible = (await Pack.find(visiblePacksQuery(req.user)).select('_id').lean()).map(p => p._id);
    const rows = await Feedback.aggregate([
        { $match: { status: 'open', $or: [{ pack: null }, { pack: { $in: visible } }] } },
        { $group: { _id: { pack: '$pack', launcher: { $eq: ['$area', LAUNCHER] } }, count: { $sum: 1 } } },
    ]);
    const counts = {};
    for (const row of rows) counts[row._id.launcher ? LAUNCHER : row._id.pack ? String(row._id.pack) : GENERAL] = row.count;
    res.json(counts);
});

// GET /feedback?pack=<id|general>
router.get('/', requireAuth, async (req, res) => {
    const filter = packFilter(req.query.pack);
    if (!filter) return res.status(400).json({ error: 'Geçersiz paket.' });
    if (filter.pack && !canSeePack(req.user, await Pack.findById(filter.pack).select('roles author mirrorAll').lean()))
        return res.status(404).json({ error: 'Paket bulunamadı.' });

    // Açıklar önce, sonra en yeniler
    const items = await Feedback.find(filter).sort({ status: -1, createdAt: -1 }).limit(300).lean();
    const avatars = await avatarVersions(items);
    res.json(items.map(i => toClient(i, req.user, avatars)));
});

// POST /feedback { pack, kind, text }
router.post('/', requireAuth, async (req, res) => {
    const text = String(req.body.text || '').trim();
    const area = req.body.pack === LAUNCHER ? LAUNCHER : 'packs';
    const kind = KINDS[area].includes(req.body.kind) ? req.body.kind : KINDS[area][area === LAUNCHER ? 1 : 0];
    if (text.length < 3) return res.status(400).json({ error: 'Biraz daha yaz.' });
    if (text.length > MAX_TEXT) return res.status(400).json({ error: `En fazla ${MAX_TEXT} karakter yazabilirsin.` });

    const filter = packFilter(req.body.pack);
    if (!filter) return res.status(400).json({ error: 'Geçersiz paket.' });
    if (filter.pack && !canSeePack(req.user, await Pack.findById(filter.pack).select('roles author mirrorAll').lean()))
        return res.status(404).json({ error: 'Paket bulunamadı.' });

    const last = await Feedback.findOne({ authorId: req.user._id }).sort({ createdAt: -1 }).select('createdAt').lean();
    if (last && Date.now() - new Date(last.createdAt).getTime() < POST_INTERVAL_MS)
        return res.status(429).json({ error: 'Biraz bekleyip tekrar dene.' });

    const open = await Feedback.countDocuments({ authorId: req.user._id, status: 'open' });
    if (open >= MAX_OPEN_PER_USER)
        return res.status(429).json({ error: 'Çok fazla açık geri bildirimin var. Eskilerden bazılarını sil.' });

    const short = v => (typeof v === 'string' ? v.trim().slice(0, 40) : '');
    const meta = area === LAUNCHER && req.body.meta ? { version: short(req.body.meta.version), platform: short(req.body.meta.platform) } : undefined;
    let attachments;
    try { attachments = await ownAttachments(req.body.attachments, req.user); }
    catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
    const item = await Feedback.create({
        area, pack: filter.pack, kind, text, meta, attachments,
        author: req.user.username, authorId: req.user._id,
    });
    res.status(201).json(toClient(item.toObject(), req.user, new Map([[req.user.username, req.user.avatarVersion || 0]])));
});

// PATCH /feedback/:id { status?, reply? } — yalnızca admin
router.patch('/:id', requireAuth, async (req, res) => {
    if (!req.user.isAdmin) return res.status(403).json({ error: 'Bu işlem için admin yetkisi gerekli.' });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Bulunamadı.' });

    const set = { updatedAt: new Date() };
    if (req.body.status !== undefined) {
        if (!['open', 'done'].includes(req.body.status)) return res.status(400).json({ error: 'Geçersiz durum.' });
        set.status = req.body.status;
    }
    if (req.body.reply !== undefined) {
        const reply = String(req.body.reply || '').trim();
        if (reply.length > MAX_REPLY) return res.status(400).json({ error: `Yanıt en fazla ${MAX_REPLY} karakter olabilir.` });
        set.reply = reply;
        set.repliedBy = reply ? req.user.username : '';
    }

    const item = await Feedback.findByIdAndUpdate(req.params.id, { $set: set }, { returnDocument: 'after' }).lean();
    if (!item) return res.status(404).json({ error: 'Bulunamadı.' });
    res.json(toClient(item, req.user, await avatarVersions([item])));
});

// POST /feedback/:id/messages { text } — yazan kişi ya da admin yanıtlar. Yazan kişi "yapıldı"dan sonra yazarsa yeniden açılır.
router.post('/:id/messages', requireAuth, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Bulunamadı.' });
    const text = String(req.body.text || '').trim();
    if (text.length < 1) return res.status(400).json({ error: 'Bir şey yaz.' });
    if (text.length > MAX_TEXT) return res.status(400).json({ error: `En fazla ${MAX_TEXT} karakter yazabilirsin.` });
    const item = await Feedback.findById(req.params.id).lean();
    if (!item) return res.status(404).json({ error: 'Bulunamadı.' });
    const isAuthor = String(item.authorId) === String(req.user._id);
    if (!isAuthor && !req.user.isAdmin) return res.status(403).json({ error: 'Yalnızca yazan kişi ve adminler yanıtlayabilir.' });
    if ((item.messages || []).length >= 100) return res.status(400).json({ error: 'Bu konuşma çok uzadı; yeni bir bildirim aç.' });
    const update = {
        $push: { messages: { author: req.user.username, admin: !!req.user.isAdmin && !isAuthor, text, at: new Date() } },
        $set: { updatedAt: new Date(), ...(isAuthor && !req.user.isAdmin && item.status === 'done' ? { status: 'open' } : {}) },
    };
    const updated = await Feedback.findByIdAndUpdate(item._id, update, { returnDocument: 'after' }).lean();
    res.status(201).json(toClient(updated, req.user, await avatarVersions([updated])));
});

// DELETE /feedback/:id — yazan kişi ya da admin
router.delete('/:id', requireAuth, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Bulunamadı.' });
    const item = await Feedback.findById(req.params.id).select('authorId attachments').lean();
    if (!item) return res.status(404).json({ error: 'Bulunamadı.' });
    if (String(item.authorId) !== String(req.user._id) && !req.user.isAdmin)
        return res.status(403).json({ error: 'Yalnızca kendi yazdıklarını silebilirsin.' });

    await Feedback.deleteOne({ _id: item._id });
    await deleteFiles(item);
    res.json({ success: true });
});

module.exports = router;
