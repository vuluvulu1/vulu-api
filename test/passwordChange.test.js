const test = require('node:test');
const assert = require('node:assert');
const { createRefreshService } = require('../lib/refreshTokens');
const { changePassword } = require('../lib/passwordChange');

function memoryStore() {
    const docs = [];
    let id = 0;
    return {
        async insert(doc) { docs.push({ ...doc, _id: ++id }); },
        async findByHash(h) { return docs.find(d => d.tokenHash === h) || null; },
        async markUsed(_id, at) { const d = docs.find(x => x._id === _id && !x.usedAt); if (!d) return false; d.usedAt = at; return true; },
        async unmarkUsed(_id) { const d = docs.find(x => x._id === _id); if (d) d.usedAt = null; },
        async deleteFamily(f) { for (let i = docs.length - 1; i >= 0; i--) if (docs[i].family === f) docs.splice(i, 1); },
    };
}

function setup() {
    const user = { username: 'ali', isActive: true, tokenVersion: 0, passwordHash: 'h:eski' };
    const refreshTokens = createRefreshService({ store: memoryStore(), findUser: async () => user });
    const deps = {
        compare: async (plain, h) => h === `h:${plain}`,
        hash: async plain => `h:${plain}`,
        setFields: async (u, f) => Object.assign(u, f),
        cleanup: async () => {},
        signToken: u => `jwt:${u.tokenVersion}`,
        refreshTokens,
    };
    return { user, refreshTokens, deps };
}

test('refresh istenince yeni yenileme token\'ı verilir ve şifre değişiminden sonra geçerlidir', async () => {
    const { user, refreshTokens, deps } = setup();
    const old = await refreshTokens.issue(user);
    const r = await changePassword(user, { currentPassword: 'eski', newPassword: 'yenisifre', refresh: true }, deps);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.token, 'jwt:1');
    assert.ok(r.body.refreshToken, 'yenileme token\'ı gelmeli');
    assert.strictEqual((await refreshTokens.rotate(r.body.refreshToken)).ok, true);
    assert.strictEqual((await refreshTokens.rotate(old)).ok, false, 'eski token geçmemeli');
});

test('refresh istenmezse yenileme token\'ı yok (eski launcher)', async () => {
    const { user, deps } = setup();
    const r = await changePassword(user, { currentPassword: 'eski', newPassword: 'yenisifre' }, deps);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.refreshToken, undefined);
});

test('yanlış mevcut şifrede hiçbir şey değişmez', async () => {
    const { user, deps } = setup();
    const r = await changePassword(user, { currentPassword: 'yanlis', newPassword: 'yenisifre', refresh: true }, deps);
    assert.strictEqual(r.status, 400);
    assert.strictEqual(user.tokenVersion, 0);
    assert.strictEqual(r.body.refreshToken, undefined);
});
