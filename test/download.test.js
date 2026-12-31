const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const Module = require('node:module');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-secret';

const users = { ali: { username: 'ali', isActive: true, tokenVersion: 0 }, kapali: { username: 'kapali', isActive: false } };
const stub = (path, exports) => { const id = require.resolve(path); const m = new Module(id); m.exports = exports; m.loaded = true; require.cache[id] = m; };
stub('../models/User', { findOne: async q => users[q.username] || null });
const counted = [];
stub('mongoose', { connection: { db: { collection: () => ({ updateOne: async q => { counted.push(q._id); } }) } }, Schema: class { index() {} }, model: () => ({}) });

const express = require('express');
const { signToken, requireAuth } = require('../middleware/auth');

test('launcher indirmesi yalnızca girişli kullanıcıya verilen bağlantıyla açılır', async t => {
    const app = express();
    app.use('/download', require('../routes/download'));
    app.get('/private', requireAuth, (_req, res) => res.json({ ok: true }));
    const server = await new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => server.close());
    const call = (path, { token, ...init } = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`,
        { redirect: 'manual', headers: { 'user-agent': 'Firefox', ...(token && { Authorization: 'Bearer ' + token }) }, ...init });
    const link = (kind, token) => call(`/download/${kind}/link`, { method: 'POST', token });
    const session = signToken(users.ali);

    const open = await call('/download/windows');
    assert.strictEqual(open.headers.get('location'), '/launcher', 'bağlantısız istek giriş sayfasına gider');
    assert.strictEqual((await link('windows')).status, 401);
    assert.strictEqual((await link('windows', signToken(users.kapali))).status, 403, 'kapalı hesap indiremez');
    assert.strictEqual((await link('constructor', session)).status, 404);
    assert.strictEqual(counted.length, 0);

    const { path } = await (await link('windows', session)).json();
    const file = await call(path);
    assert.strictEqual(file.status, 302);
    assert.strictEqual(file.headers.get('location'), '/releases/rs/vulu.exe');
    assert.deepStrictEqual(counted, ['windows']);

    const ticket = new URLSearchParams(path.split('?')[1]).get('t');
    const denied = async p => assert.strictEqual((await call(p)).headers.get('location'), '/launcher', p);
    await denied(`/download/linux?t=${ticket}`);
    await denied(`/download/windows?t=${session}`);
    await denied(`/download/windows?t=${ticket}&t=${ticket}`);
    await denied('/download/windows?t=' + jwt.sign({ use: 'download', kind: 'windows' }, process.env.JWT_SECRET, { expiresIn: -1 }));
    assert.strictEqual((await call('/private', { token: ticket })).status, 401, 'indirme bağlantısı oturum yerine geçmez');
});
