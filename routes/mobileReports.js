const express = require('express');
const mongoose = require('mongoose');
const MobileReport = require('../models/MobileReport');
const Setting = require('../models/Setting');
const reports = require('../lib/mobileReports');
const { createCounter } = require('../middleware/rateLimit');

// vulu mobil deneme raporları. Telefon gönderir (uygulamadaki sabit anahtarla; uygulama açık olduğu için bu yalnızca
// rastgele isteklere karşı bir süzgeç), okuma ise sunucuya ilk gösterilen okuma anahtarıyla yapılır.
const router = express.Router();

const UPLOAD_KEY = 'vulu-mobil-rapor-1';
const TOKEN_SETTING = 'mobileReports.readTokenHash';
const KEEP = 50;
const uploadLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 30 });
const claimLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 10 });

const storedHash = async () => (await Setting.findOne({ key: TOKEN_SETTING }).lean())?.value || null;
const readToken = req => req.get('X-Vulu-Report-Token');

async function requireReader(req, res, next) {
    try {
        if (!reports.tokenMatches(await storedHash(), readToken(req))) return res.status(403).json({ error: 'Okuma anahtarı geçersiz.' });
        next();
    } catch (err) { next(err); }
}

router.post('/', express.text({ limit: reports.MAX_BYTES + 64 * 1024, type: 'text/plain' }), async (req, res, next) => {
    try {
        if (req.get('X-Vulu-Report-Key') !== UPLOAD_KEY) return res.status(403).json({ error: 'Anahtar yok.' });
        if (uploadLimit.hit(req.ip || 'unknown')) return res.status(429).json({ error: 'Çok fazla rapor.' });
        if (!reports.acceptable(req.body)) return res.status(400).json({ error: 'Bu bir vulu mobil raporu değil ya da çok büyük.' });
        const doc = await MobileReport.create({ text: req.body, size: Buffer.byteLength(req.body, 'utf8'), ...reports.describe(req.body) });
        const old = await MobileReport.find({}, { _id: 1 }).sort({ createdAt: -1 }).skip(KEEP).lean();
        if (old.length) await MobileReport.deleteMany({ _id: { $in: old.map(o => o._id) } });
        res.status(201).json({ id: String(doc._id) });
    } catch (err) { next(err); }
});

router.post('/claim', async (req, res, next) => {
    try {
        if (claimLimit.hit(req.ip || 'unknown')) return res.status(429).json({ error: 'Çok fazla deneme.' });
        const token = readToken(req);
        switch (reports.claimDecision(await storedHash(), token)) {
            case 'too-short': return res.status(400).json({ error: `Anahtar en az ${reports.MIN_TOKEN} karakter olmalı.` });
            case 'taken': return res.status(403).json({ error: 'Okuma anahtarı zaten belirlenmiş.' });
            case 'same': return res.json({ ok: true, claimed: false });
            case 'store':
                // Aynı anda iki istek gelirse yalnızca biri yazar
                await Setting.updateOne({ key: TOKEN_SETTING }, { $setOnInsert: { value: reports.hash(token), updatedAt: new Date() } }, { upsert: true });
                if (!reports.tokenMatches(await storedHash(), token)) return res.status(403).json({ error: 'Okuma anahtarı zaten belirlenmiş.' });
                return res.status(201).json({ ok: true, claimed: true });
        }
    } catch (err) { next(err); }
});

router.get('/', requireReader, async (req, res, next) => {
    try {
        const list = await MobileReport.find({}, { text: 0 }).sort({ createdAt: -1 }).limit(KEEP).lean();
        res.json(list.map(r => ({ id: String(r._id), createdAt: r.createdAt, size: r.size, version: r.version, device: r.device, choice: r.choice })));
    } catch (err) { next(err); }
});

const sendText = (res, doc) => {
    if (!doc) return res.status(404).json({ error: 'Rapor yok.' });
    res.set('X-Report-Id', String(doc._id)).set('X-Report-Created', doc.createdAt.toISOString()).type('text/plain; charset=utf-8').send(doc.text);
};

router.get('/latest', requireReader, async (req, res, next) => {
    try { sendText(res, await MobileReport.findOne().sort({ createdAt: -1 }).lean()); } catch (err) { next(err); }
});

router.get('/:id', requireReader, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: 'Rapor yok.' });
        sendText(res, await MobileReport.findById(req.params.id).lean());
    } catch (err) { next(err); }
});

module.exports = router;
