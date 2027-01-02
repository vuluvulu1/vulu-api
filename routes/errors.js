const express = require('express');
const mongoose = require('mongoose');
const ErrorReport = require('../models/ErrorReport');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { createCounter } = require('../middleware/rateLimit');
const { clean, upsertOf, reopens, MAX_PER_REQUEST, MAX_VERSIONS } = require('../lib/errorReports');

const router = express.Router();
router.use(requireAuth);

// Farklı hata sayısı sınırı: veritabanını dolduramasınlar (en eskisi yer açar)
const MAX_DOCS = 2000;
const perUser = createCounter({ windowMs: 60 * 60 * 1000, max: 30 });

const toClient = d => ({
    id: String(d._id), kind: d.kind, message: d.message, context: d.context, platform: d.platform, game: d.game,
    lastVersion: d.lastVersion, versions: d.versions, count: d.count, status: d.status, firstAt: d.firstAt, lastAt: d.lastAt,
});

async function save(report) {
    const [filter, update] = upsertOf(report);
    const opts = { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true };
    let doc;
    try { doc = await ErrorReport.findOneAndUpdate(filter, update, opts).lean(); }
    catch (err) {
        if (err.code !== 11000) throw err; // aynı hata aynı anda iki kişiden ilk kez geldi
        doc = await ErrorReport.findOneAndUpdate(filter, update, opts).lean();
    }
    if (doc.versions.includes(report.version)) return;
    // $ne: aynı anda gelen iki rapor sürümü iki kez yazmasın
    await ErrorReport.updateOne({ _id: doc._id, versions: { $ne: report.version } }, {
        $push: { versions: { $each: [report.version], $slice: -MAX_VERSIONS } },
        ...(reopens(doc, report.version) ? { $set: { status: 'open' } } : {}),
    });
}

// POST /errors { reports: [...] } — launcher, yalnızca kullanıcı izin verdiyse
router.post('/', async (req, res) => {
    if (!Array.isArray(req.body?.reports)) return res.status(400).json({ error: 'Rapor yok.' });
    if (perUser.hit(req.user.username)) return res.status(429).json({ error: 'Çok fazla hata raporu. Sonra yeniden denenecek.' });
    const reports = req.body.reports.slice(0, MAX_PER_REQUEST).map(clean).filter(Boolean);
    for (const r of reports) await save(r);
    const extra = await ErrorReport.estimatedDocumentCount() - MAX_DOCS;
    if (extra > 0) {
        const old = await ErrorReport.find().sort({ lastAt: 1 }).limit(extra).select('_id').lean();
        await ErrorReport.deleteMany({ _id: { $in: old.map(d => d._id) } });
    }
    res.status(201).json({ saved: reports.length });
});

// GET /errors?status=open|done — en son görülen üstte
router.get('/', requireAdmin, async (req, res) => {
    const status = req.query.status === 'done' ? 'done' : 'open';
    res.json((await ErrorReport.find({ status }).sort({ lastAt: -1 }).limit(300).lean()).map(toClient));
});

// PUT /errors/:id { status }
router.put('/:id', requireAdmin, async (req, res) => {
    if (!['open', 'done'].includes(req.body?.status)) return res.status(400).json({ error: 'Geçersiz durum.' });
    const doc = mongoose.isValidObjectId(req.params.id)
        ? await ErrorReport.findByIdAndUpdate(req.params.id, { $set: { status: req.body.status } }, { returnDocument: 'after' }).lean() : null;
    if (!doc) return res.status(404).json({ error: 'Bulunamadı.' });
    res.json(toClient(doc));
});

module.exports = router;
