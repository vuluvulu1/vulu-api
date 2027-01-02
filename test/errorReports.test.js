const test = require('node:test');
const assert = require('node:assert');
const { clean, fingerprint, reopens } = require('../lib/errorReports');

const base = { kind: 'ui', message: 'ağ hatası: maven isteği reddetti (404)', version: '0.34.0', platform: 'windows', at: Date.now() / 1000 - 60 };

test('bozuk rapor atılır, uzun alanlar kısaltılır', () => {
    for (const bad of [null, 'x', {}, { ...base, kind: 'baska' }, { ...base, message: '  ' }, { ...base, message: { $gt: '' } }]) assert.strictEqual(clean(bad), null);
    const r = clean({ ...base, message: 'x'.repeat(5000), context: [...Array(50).fill('satır'), 7, { a: 1 }], game: 5 });
    assert.strictEqual(r.message.length, 1000);
    assert.ok(r.context.length <= 20 && r.context.every(l => l === 'satır'));
    assert.strictEqual(r.game, '');
});

test('yanlış saat şimdiye çekilir', () => {
    for (const at of [Date.now() / 1000 + 1e6, 0, 'yok', undefined]) assert.ok(Math.abs(clean({ ...base, at }).at - Date.now()) < 5000);
});

test('değişken parçalar aynı hatayı ayırmaz, durum kodu ayırır', () => {
    const f = message => fingerprint(clean({ ...base, message }));
    assert.strictEqual(f('özet tutmuyor: ' + 'ab12'.repeat(10)), f('özet tutmuyor: ' + 'cd34'.repeat(10)));
    assert.notStrictEqual(f('reddetti (404)'), f('reddetti (500)'));
    assert.notStrictEqual(f('forge 1.20.1-47.4.0'), f('forge 1.20.1-47.3.0'));
});

test('çözülen hata yalnızca yeni sürümde yeniden açılır', () => {
    const doc = { status: 'done', versions: ['0.34.0'] };
    assert.deepStrictEqual([reopens(doc, '0.34.0'), reopens(doc, '0.35.0'), reopens({ ...doc, status: 'open' }, '0.35.0')], [false, true, false]);
});
