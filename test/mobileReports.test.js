const test = require('node:test');
const assert = require('node:assert');
const reports = require('../lib/mobileReports');

test('rapor başlığından sürüm, paket ve cihaz okunur', () => {
    const text = 'vulu mobil 0.5.2 — deneme raporu\nTelefon: INFINIX Infinix X6831 · Mediatek\nSeçim: Nuclear Tech: New Horizons 2.14.0 (CurseForge 8792755)\nAyarlar: 4096 MB\n\n── son deneme ──\n{}';
    assert.deepStrictEqual(reports.describe(text), {
        version: '0.5.2',
        device: 'INFINIX Infinix X6831 · Mediatek',
        choice: 'Nuclear Tech: New Horizons 2.14.0 (CurseForge 8792755)',
    });
    assert.deepStrictEqual(reports.describe('çöp'), { version: '', device: '', choice: '' });
});

test('yalnızca vulu raporu olan, sınır içindeki metin kabul edilir', () => {
    assert.strictEqual(reports.acceptable('vulu mobil 0.5.2 — deneme raporu\nx'), true);
    assert.strictEqual(reports.acceptable('merhaba'), false);
    assert.strictEqual(reports.acceptable(''), false);
    assert.strictEqual(reports.acceptable(42), false);
    assert.strictEqual(reports.acceptable('vulu mobil 1 — deneme raporu\n' + 'x'.repeat(reports.MAX_BYTES)), false);
});

test('okuma anahtarı: ilk gösterilen kaydedilir, sonra yalnızca o geçer', () => {
    assert.strictEqual(reports.claimDecision(null, 'kisa'), 'too-short');
    const token = 'a'.repeat(24);
    assert.strictEqual(reports.claimDecision(null, token), 'store');
    const stored = reports.hash(token);
    assert.strictEqual(reports.claimDecision(stored, token), 'same');
    assert.strictEqual(reports.claimDecision(stored, 'b'.repeat(24)), 'taken');
    assert.strictEqual(reports.tokenMatches(stored, token), true);
    assert.strictEqual(reports.tokenMatches(stored, 'b'.repeat(24)), false);
    assert.strictEqual(reports.tokenMatches(stored, undefined), false);
    assert.strictEqual(reports.tokenMatches(null, token), false);
});
