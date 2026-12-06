const test = require('node:test');
const assert = require('node:assert');
const { createRefreshService, LIFETIME_MS } = require('../lib/refreshTokens');

// Bellekte sahte depo: Mongo modelinin kullandığımız dört işlemi
function memoryStore() {
    const docs = [];
    let id = 0;
    return {
        docs,
        async insert(doc) { docs.push({ ...doc, _id: ++id }); },
        async findByHash(tokenHash) { return docs.find(d => d.tokenHash === tokenHash) || null; },
        async markUsed(_id, at) {
            const d = docs.find(x => x._id === _id && !x.usedAt);
            if (!d) return false;
            d.usedAt = at;
            return true;
        },
        async unmarkUsed(_id) { const d = docs.find(x => x._id === _id); if (d) d.usedAt = null; },
        async deleteFamily(family) { for (let i = docs.length - 1; i >= 0; i--) if (docs[i].family === family) docs.splice(i, 1); },
    };
}

function setup(users = { ali: { username: 'ali', isActive: true, tokenVersion: 0 } }) {
    let now = 1_000_000;
    const store = memoryStore();
    const svc = createRefreshService({ store, findUser: async name => users[name] || null, now: () => now });
    return { svc, store, users, advance: ms => { now += ms; } };
}

test('yenileme yeni token verir, eskisi bir daha geçmez ve aile iptal olur', async () => {
    const { svc, store } = setup();
    const first = await svc.issue({ username: 'ali', tokenVersion: 0 });
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!store.docs.some(d => d.tokenHash === first), 'düz token saklanmaz');

    const r1 = await svc.rotate(first);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.user.username, 'ali');
    assert.notStrictEqual(r1.refreshToken, first);

    // Çalınmış token: eskisi tekrar gelince bütün aile (yenisi dahil) kapanır
    const reuse = await svc.rotate(first);
    assert.deepStrictEqual([reuse.ok, reuse.reason], [false, 'reused']);
    const after = await svc.rotate(r1.refreshToken);
    assert.deepStrictEqual([after.ok, after.reason], [false, 'invalid']);
    assert.strictEqual(store.docs.length, 0);
});

test('süresi geçen ve bilinmeyen token reddedilir', async () => {
    const { svc, advance } = setup();
    assert.strictEqual((await svc.rotate('yok')).reason, 'invalid');
    assert.strictEqual((await svc.rotate('')).reason, 'invalid');
    const t = await svc.issue({ username: 'ali', tokenVersion: 0 });
    advance(LIFETIME_MS + 1);
    assert.strictEqual((await svc.rotate(t)).reason, 'invalid');
});

test('şifre değişince (tokenVersion) ve hesap kapanınca geçmez', async () => {
    const { svc, users } = setup();
    const t = await svc.issue({ username: 'ali', tokenVersion: 0 });
    users.ali.tokenVersion = 1;
    assert.strictEqual((await svc.rotate(t)).reason, 'invalid');

    users.ali.tokenVersion = 1;
    const t2 = await svc.issue(users.ali);
    users.ali.isActive = false;
    assert.strictEqual((await svc.rotate(t2)).reason, 'disabled');
});

test('her yenileme ömrü baştan başlatır (kayan 90 gün)', async () => {
    const { svc, advance } = setup();
    let t = await svc.issue({ username: 'ali', tokenVersion: 0 });
    for (let i = 0; i < 3; i++) {
        advance(LIFETIME_MS - 1000);
        const r = await svc.rotate(t);
        assert.strictEqual(r.ok, true, `${i}. yenileme`);
        t = r.refreshToken;
    }
});

test('çıkış aileyi siler', async () => {
    const { svc, store } = setup();
    const t = await svc.issue({ username: 'ali', tokenVersion: 0 });
    const r = await svc.rotate(t);
    await svc.revoke(r.refreshToken);
    assert.strictEqual(store.docs.length, 0);
    await svc.revoke('yok'); // bilinmeyen token hata vermez
});

test('yeni token yazılamazsa eski token geçerli kalır (sonraki yenileme çalınma sayılmaz)', async () => {
    const { svc, store } = setup();
    const t = await svc.issue({ username: 'ali', tokenVersion: 0 });
    const insert = store.insert;
    store.insert = async () => { throw new Error('veritabanı geçici hatası'); };
    await assert.rejects(svc.rotate(t), /geçici/);
    store.insert = insert;
    const r = await svc.rotate(t);
    assert.strictEqual(r.ok, true, `ikinci deneme geçmeli: ${r.reason}`);
});
