const express = require('express');
const mongoose = require('mongoose');
const PackShare = require('../models/PackShare');
const User = require('../models/User');
const Friendship = require('../models/Friendship');
const { requireAuth } = require('../middleware/auth');
const { createCounter } = require('../middleware/rateLimit');

/**
 * Arkadaşa paket gönderme: herkes kendi paketini bir kişiye gönderebilir (vulu Packs'te yayınlamadan).
 * Launcher önce ayar dosyalarının zip'ini yükler, sonra paylaşımı oluşturur ve kişiye mesajla kart gönderir.
 * Paylaşımı yalnızca gönderen ve alıcı görebilir; 30 gün sonra dosyasıyla birlikte silinir.
 */
const router = express.Router();
router.use(requireAuth);

const BUCKET = 'packshares';
const MAX_OVERRIDES = 100 * 1024 * 1024;
const KEEP_DAYS = 30;
const MAX_ACTIVE = 20;                       // kişi başına aynı anda en çok paylaşım
const LOADERS = ['vanilla', 'fabric', 'quilt', 'forge', 'neoforge'];
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const NAME = /^[A-Za-z0-9_]{3,16}$/;
const MOD_HOSTS = ['https://cdn.modrinth.com/', 'https://edge.forgecdn.net/', 'https://mediafilez.forgecdn.net/'];
const MANUAL_HOST = 'https://www.curseforge.com/';
const createLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 20 });
const uploadLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 20 });   // zip yüklemesi (paylaşıma bağlanmayanlar 24 saatte silinir)

const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: BUCKET });
const files = () => mongoose.connection.db.collection(`${BUCKET}.files`);

async function deleteFile(id) {
    if (!id) return;
    try { await bucket().delete(new mongoose.Types.ObjectId(String(id))); } catch { /* zaten silinmiş */ }
}

/** Süresi geçen paylaşımlar ve paylaşıma bağlanmamış eski yüklemeler silinir (yeni paylaşımda ve saatte bir). */
async function sweep() {
    try {
        const expired = await PackShare.find({ expiresAt: { $lt: new Date() } }).select('overridesFileId').lean();
        for (const s of expired) await deleteFile(s.overridesFileId);
        if (expired.length) await PackShare.deleteMany({ _id: { $in: expired.map(s => s._id) } });
        const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const orphans = await files().find({ uploadDate: { $lt: day } }).project({ _id: 1 }).toArray();
        for (const f of orphans) if (!(await PackShare.exists({ overridesFileId: f._id }))) await deleteFile(f._id);
    } catch { /* bir sonraki turda */ }
}
setInterval(sweep, 60 * 60 * 1000).unref();

function toClient(share) {
    return {
        id: String(share._id),
        name: share.name,
        description: '',
        author: share.owner,
        recipient: share.recipient,
        mcVersion: share.mcVersion,
        loader: share.loader,
        loaderVersion: share.loaderVersion || null,
        recommendedRamGb: share.recommendedRamGb || 8,
        revision: 1,
        createdAt: share.createdAt,
        updatedAt: share.createdAt,
        expiresAt: share.expiresAt,
        mods: (share.mods || []).map(m => ({ ...(typeof m.toObject === 'function' ? m.toObject() : m), mirrored: false })),
        includes: [],
        overridesSize: share.overridesSize || 0,
    };
}

async function findVisible(id, username) {
    if (!mongoose.isValidObjectId(id)) return null;
    const share = await PackShare.findById(id);
    if (!share || share.expiresAt < new Date() || (share.owner !== username && share.recipient !== username)) return null;
    return share;
}

// POST /packshares/files — ayar dosyalarının zip'i (100 MB'a kadar)
router.post('/files', (req, res) => {
    if (uploadLimit.hit(req.user.username)) return res.status(429).json({ error: 'Çok sık paket gönderiyorsun, biraz bekle.' });
    if (Number(req.headers['content-length'] || 0) > MAX_OVERRIDES)
        return res.status(413).json({ error: 'Paket dosyaları 100 MB\'ı aşıyor.' });
    const upload = bucket().openUploadStream(`overrides-${Date.now()}`, { metadata: { uploadedBy: req.user.username } });
    let size = 0, finished = false;
    const fail = (status, error) => {
        if (finished) return;
        finished = true;
        req.unpipe(upload);
        upload.abort().catch(() => { });
        res.status(status).json({ error });
    };
    req.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_OVERRIDES) fail(413, 'Paket dosyaları 100 MB\'ı aşıyor.');
    });
    req.on('aborted', () => fail(400, 'Yükleme yarıda kaldı.'));
    upload.on('error', () => fail(500, 'Dosya kaydedilemedi.'));
    upload.on('finish', () => {
        if (finished) return;
        finished = true;
        res.json({ fileId: String(upload.id), size });
    });
    req.pipe(upload);
});

// POST /packshares — paylaşımı oluştur
router.post('/', async (req, res) => {
    const b = req.body || {};
    const me = req.user.username;
    if (createLimit.hit(me)) return res.status(429).json({ error: 'Çok sık paket gönderiyorsun, biraz bekle.' });
    const name = String(b.name || '').trim();
    if (name.length < 1 || name.length > 40) return res.status(400).json({ error: 'Paket adı 1-40 karakter olmalı.' });
    if (typeof b.to !== 'string' || !NAME.test(b.to) || b.to === me) return res.status(400).json({ error: 'Alıcı geçersiz.' });
    if (!LOADERS.includes(b.loader) || !VERSION.test(String(b.mcVersion || ''))
        || (b.loader !== 'vanilla' && !VERSION.test(String(b.loaderVersion || ''))))
        return res.status(400).json({ error: 'Sürüm bilgisi geçersiz.' });
    if (!Array.isArray(b.mods) || b.mods.length > 2000) return res.status(400).json({ error: 'Mod listesi geçersiz.' });
    if (b.mods.some(m => !m || typeof m.url !== 'string'
        || (m.manual === true ? !(m.source === 'curseforge' && m.url.startsWith(MANUAL_HOST)) : !MOD_HOSTS.some(h => m.url.startsWith(h)))))
        return res.status(400).json({ error: 'Modlar yalnızca CurseForge ya da Modrinth adreslerinden indirilebilir.' });

    const recipient = await User.findOne({ username: b.to, isActive: { $ne: false } }).select('username').lean();
    if (!recipient) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
    // Paketteki modlar alıcının bilgisayarında çalışır: yalnızca kabul edilmiş arkadaşa gönderilebilir
    if (!await Friendship.exists({ ...Friendship.pair(me, recipient.username), status: 'accepted' }))
        return res.status(403).json({ error: 'Paketi yalnızca arkadaşlarına gönderebilirsin.' });
    if (!mongoose.isValidObjectId(b.overridesFileId)) return res.status(400).json({ error: 'Paket dosyası bulunamadı, tekrar dene.' });
    const file = await files().findOne({ _id: new mongoose.Types.ObjectId(String(b.overridesFileId)), 'metadata.uploadedBy': me });
    if (!file || await PackShare.exists({ overridesFileId: file._id })) return res.status(400).json({ error: 'Paket dosyası bulunamadı, tekrar dene.' });

    await sweep();
    // En eski paylaşımlar silinir: kişi başına en çok MAX_ACTIVE
    const mine = await PackShare.find({ owner: me }).sort({ createdAt: 1 }).select('overridesFileId').lean();
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_ACTIVE + 1))) {
        await deleteFile(old.overridesFileId);
        await PackShare.deleteOne({ _id: old._id });
    }

    const ram = Number(b.recommendedRamGb);
    const share = await PackShare.create({
        owner: me, recipient: recipient.username, name,
        mcVersion: String(b.mcVersion), loader: b.loader, loaderVersion: b.loader === 'vanilla' ? null : String(b.loaderVersion),
        recommendedRamGb: Number.isInteger(ram) && ram >= 1 && ram <= 64 ? ram : 8,
        mods: b.mods.map(m => ({
            source: m.source === 'curseforge' ? 'curseforge' : 'modrinth',
            projectId: String(m.projectId || '').slice(0, 64), versionId: String(m.versionId || '').slice(0, 64),
            title: String(m.title || '').slice(0, 120), versionNumber: String(m.versionNumber || '').slice(0, 80),
            type: ['mod', 'resourcepack', 'shader'].includes(m.type) ? m.type : 'mod',
            file: String(m.file || '').slice(0, 200), iconUrl: typeof m.iconUrl === 'string' ? m.iconUrl.slice(0, 500) : undefined,
            url: m.url.slice(0, 600), sha1: typeof m.sha1 === 'string' ? m.sha1.slice(0, 40) : undefined,
            sha512: typeof m.sha512 === 'string' ? m.sha512.slice(0, 128) : undefined,
            size: Number(m.size) || 0, manual: m.manual === true,
        })),
        overridesFileId: file._id, overridesSize: file.length || 0,
        expiresAt: new Date(Date.now() + KEEP_DAYS * 24 * 60 * 60 * 1000),
    });
    res.status(201).json(toClient(share));
});

// GET /packshares/:id — yalnızca gönderen ve alıcı
router.get('/:id', async (req, res) => {
    const share = await findVisible(req.params.id, req.user.username);
    if (!share) return res.status(404).json({ error: 'Gönderilen paket bulunamadı ya da süresi doldu.' });
    res.json(toClient(share));
});

// GET /packshares/:id/overrides
router.get('/:id/overrides', async (req, res) => {
    const share = await findVisible(req.params.id, req.user.username);
    if (!share) return res.status(404).json({ error: 'Gönderilen paket bulunamadı ya da süresi doldu.' });
    res.set('Content-Type', 'application/zip');
    res.set('Content-Length', String(share.overridesSize || ''));
    bucket().openDownloadStream(share.overridesFileId)
        .on('error', () => { if (!res.headersSent) res.status(404); res.end(); })
        .pipe(res);
});

module.exports = router;
