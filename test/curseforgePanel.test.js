const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const Module = require('node:module');

process.env.JWT_SECRET = 'test-secret';
process.env.CURSEFORGE_API_KEY = 'gizli-anahtar';

// Modeller yerine bellekte kayıtlar (veritabanı gerekmez)
const users = { ali: { username: 'ali', isActive: true, tokenVersion: 0 } };
const tokens = [];
const stub = (path, exports) => { const id = require.resolve(path); const m = new Module(id); m.exports = exports; m.loaded = true; require.cache[id] = m; };
stub('../models/User', { findOne: async q => users[q.username] || null });
stub('../models/PanelToken', {
    findOne: async q => tokens.find(t => t.tokenHash === q.tokenHash) || null,
    deleteOne: async q => { tokens.splice(tokens.findIndex(t => t._id === q._id), 1); },
    updateOne: async () => {},
});

const express = require('express');
const { signToken, requireAuth, panelTokenHash } = require('../middleware/auth');

const listen = app => new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
const url = (s, p) => `http://127.0.0.1:${s.address().port}${p}`;

test('panel token\'ı CurseForge vekilini okuyabilir, başka uçlara giremez', async t => {
    const seen = [];
    const upstream = await listen((req, res) => { seen.push(req.headers); res.setHeader('Content-Type', 'application/json'); res.end('{"data":[]}'); });
    process.env.CURSEFORGE_API_BASE = url(upstream, '');
    const app = express();
    app.use('/curseforge', require('../routes/curseforge'));
    app.get('/private', requireAuth, (_req, res) => res.json({ ok: true }));
    const api = await listen(app);
    t.after(() => { api.close(); upstream.close(); });

    tokens.push({ _id: 1, tokenHash: panelTokenHash('vpt_gecerli'), username: 'ali', tokenVersion: 0, lastUsedAt: new Date() });
    const get = (path, token) => fetch(url(api, path), { headers: token ? { Authorization: 'Bearer ' + token } : {} });

    const ok = await get('/curseforge/search?classId=6', 'vpt_gecerli');
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(await ok.json(), { data: [] });
    assert.strictEqual(seen[0]['x-api-key'], 'gizli-anahtar');
    assert.ok(!seen[0].authorization, 'panel token\'ı CurseForge\'a gitmez');

    assert.strictEqual((await get('/curseforge/search?classId=6', signToken(users.ali))).status, 200, 'launcher oturumu çalışmaya devam eder');
    assert.strictEqual((await get('/curseforge/search?classId=6')).status, 401);
    assert.strictEqual((await get('/curseforge/search?classId=6', 'vpt_yanlis')).status, 401);
    assert.strictEqual((await get('/private', 'vpt_gecerli')).status, 401, 'panel token\'ı diğer uçlarda geçmez');

    users.ali.tokenVersion = 1;                      // şifre değişti: panel bağlantısı kapanır
    assert.strictEqual((await get('/curseforge/search?classId=6', 'vpt_gecerli')).status, 401);
    assert.strictEqual(tokens.length, 0);
});
