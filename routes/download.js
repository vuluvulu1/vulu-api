const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { requireAuth } = require('../middleware/auth');

/**
 * Launcher indirmesi yalnızca üyelere açıktır: site girişli kullanıcı için kısa ömürlü bir bağlantı ister
 * (POST /download/:kind/link), tarayıcı onu açınca sayaç artar ve asıl dosyaya yönlendirilir. Bağlantısı olmayan
 * (README'deki eski adres, paylaşılmış bağlantı) sitedeki launcher sayfasına gider ve orada giriş yapar.
 * /releases altındaki dosyaların kendisi web sunucusundan gelir; launcher'ın güncellemeleri için hâlâ girişsiz açıktır.
 * Yalnızca kurulum indirmeleri sayılır; launcher'ın kendi güncellemeleri doğrudan /releases'ten
 * iner ve sayılmaz. Aynı adresten bir saat içindeki tekrarlar ve bağlantı önizlemesi yapan botlar sayılmaz.
 */
const router = express.Router();

// Yeni (Rust) launcher: kendini kuran tek dosya. Sabit adlar her kararlı yayında yeni sürüme bağlanır
// (vulu-launcher tools/publish-release.sh).
const FILES = {
    windows: '/releases/rs/vulu.exe',
    linux: '/releases/rs/vulu-x86_64',
    android: '/releases/android/vulu-launcher.apk',
};
const REPEAT_MS = 60 * 60 * 1000;
const BOT = /bot|crawl|spider|slurp|preview|discord|whatsapp|telegram|facebookexternalhit|embed|curl|wget|python|headless/i;

const recent = new Map();   // "ip|tür" → son sayılma zamanı
setInterval(() => {
    const now = Date.now();
    for (const [key, at] of recent) if (now - at > REPEAT_MS) recent.delete(key);
}, 10 * 60 * 1000).unref();

const counts = () => mongoose.connection.db.collection('downloads');

// Sayaçtan önceki kurulum indirmeleri: GitHub sürümlerindeki vulu-launcher-setup.exe sayısı (0.9.x–0.14.x).
// Sunucudan inen kurulumlar o dönem kayıt altına alınmadı.
const BEFORE_COUNTER = { windows: 4, linux: 0, android: 0 };

/** İndirme sayıları: { windows, linux, android, total }. */
async function downloadCounts() {
    const docs = await counts().find({ _id: { $in: Object.keys(FILES) } }).toArray();
    const result = Object.fromEntries(Object.keys(FILES).map(k => [k, (docs.find(d => d._id === k)?.count || 0) + (BEFORE_COUNTER[k] || 0)]));
    result.total = Object.values(result).reduce((a, b) => a + b, 0);
    return result;
}

const LINK_TTL = '5m';
const LINK_USE = 'download';
const LOGIN_PAGE = '/launcher';

// Bağlantıdaki token oturum token'ı değildir (username taşımaz, requireAuth kabul etmez); oturum token'ı da burada geçmez
const signLink = kind => jwt.sign({ use: LINK_USE, kind }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: LINK_TTL });
function validLink(token, kind) {
    if (typeof token !== 'string') return false;
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        return payload.use === LINK_USE && payload.kind === kind;
    } catch { return false; }
}

// POST /download/:kind/link — girişli kullanıcıya indirme adresi: { path }, API'nin köküne göre
router.post('/:kind/link', requireAuth, (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(FILES, kind)) return res.status(404).json({ error: 'Böyle bir indirme yok.' });
    res.set('Cache-Control', 'no-store');
    res.json({ path: `/download/${kind}?t=${signLink(kind)}` });
});

// GET /download/windows, /download/linux, /download/android (?t=: yukarıdaki bağlantı)
router.get('/:kind', async (req, res) => {
    const file = Object.hasOwn(FILES, req.params.kind) && FILES[req.params.kind];
    if (!file) return res.status(404).json({ error: 'Böyle bir indirme yok.' });

    res.set('Cache-Control', 'no-store');
    if (!validLink(req.query.t, req.params.kind)) return res.redirect(302, LOGIN_PAGE);

    const key = `${req.ip}|${req.params.kind}`;
    const agent = req.get('user-agent') || '';
    // HEAD yalnızca dosyayı yoklar, indirmez
    if (req.method === 'GET' && !BOT.test(agent) && agent.length > 0 && !(recent.has(key) && Date.now() - recent.get(key) < REPEAT_MS)) {
        recent.set(key, Date.now());
        try { await counts().updateOne({ _id: req.params.kind }, { $inc: { count: 1 } }, { upsert: true }); }
        catch (err) { console.error('İndirme sayılamadı:', err.message); }   // indirme sayaç yüzünden engellenmez
    }
    res.redirect(302, file);
});

router.downloadCounts = downloadCounts;
module.exports = router;
