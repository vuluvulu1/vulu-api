const crypto = require('crypto');

// Launcher hata raporları: aynı hata tek kayıtta toplanır. Burası veritabanından bağımsızdır (test/errorReports.test.js).

const KINDS = ['ui', 'log', 'panic', 'crash'];
const MAX_PER_REQUEST = 20;
const MAX_VERSIONS = 20;

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max) : '');

/** İstemciden gelen rapor; alanlar kısaltılır. Mesajı ya da türü geçersizse null. */
function clean(raw) {
    if (!raw || typeof raw !== 'object' || !KINDS.includes(raw.kind)) return null;
    const message = text(raw.message, 1000);
    if (!message) return null;
    const at = new Date(Number(raw.at) * 1000);
    const now = Date.now();
    return {
        kind: raw.kind,
        message,
        context: (Array.isArray(raw.context) ? raw.context : []).slice(-20).map(l => text(l, 500)).filter(Boolean),
        version: text(raw.version, 40) || '?',
        platform: text(raw.platform, 40),
        game: text(raw.game, 80),
        // Bilgisayarın saati yanlış olabilir: gelecekteki ya da 30 günden eski zaman yerine şimdi
        at: at.getTime() <= now && at.getTime() > now - 30 * 864e5 ? at : new Date(now),
    };
}

/** Aynı hatanın kimliği: her seferinde değişen parçalar (uuid, özet, uzun sayı) sayılmaz. */
function fingerprint(r) {
    const same = r.message.toLowerCase()
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '#')
        .replace(/\b[0-9a-f]{16,}\b/g, '#')
        .replace(/\d{6,}/g, '#')
        .replace(/\s+/g, ' ');
    return crypto.createHash('sha1').update(r.kind + '\n' + same).digest('hex');
}

/** Kaydı oluşturan ya da sayısını artıran güncelleme. */
function upsertOf(r) {
    return [
        { key: fingerprint(r) },
        {
            $setOnInsert: { kind: r.kind, firstAt: r.at, status: 'open' },
            $set: { message: r.message, context: r.context, platform: r.platform, game: r.game, lastVersion: r.version },
            $max: { lastAt: r.at },
            $inc: { count: 1 },
        },
    ];
}

/** "Çözüldü" işaretli hata, işaretlenirken bilinmeyen bir sürümde yine görüldüyse yeniden açılır. */
const reopens = (doc, version) => doc.status === 'done' && !doc.versions.includes(version);

module.exports = { clean, fingerprint, upsertOf, reopens, MAX_PER_REQUEST, MAX_VERSIONS };
