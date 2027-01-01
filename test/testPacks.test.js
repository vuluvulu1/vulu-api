const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const Module = require('node:module');

process.env.JWT_SECRET = 'test-secret';
const root = process.env.PACKFILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ayna-'));

const user = (username, isAdmin) => ({ username, isAdmin, isActive: true, tokenVersion: 0, roles: [] });
const users = { sahip: user('sahip', true), admin: user('admin', true), oyuncu: user('oyuncu', false) };
const stub = (file, exports) => { const id = require.resolve(file); const m = new Module(id); m.exports = exports; m.loaded = true; require.cache[id] = m; };
stub('../models/User', { findOne: async q => users[q.username] || null });
stub('../models/PanelToken', {});
stub('../models/Feedback', { deleteMany: async () => { } });
stub('../models/Role', { countDocuments: async () => 0 });

// Bellekte paket koleksiyonu: kodun kullandığı sorgular kadarını anlar
const packs = [];
const matches = (p, q) => Object.entries(q).every(([k, v]) => {
    if (k === '$or') return v.some(x => matches(p, x));
    if (k === 'mods.sha1') return p.mods.some(m => m.sha1 === v);
    if (v && v.$ne !== undefined) return p[k] !== v.$ne;
    if (v && v.$exists !== undefined) return (p[k] !== undefined) === v.$exists;
    if (v && v.$size !== undefined) return p[k]?.length === v.$size;
    if (v && v.$in) return (p[k] || []).some(x => v.$in.includes(x));
    return p[k] === v;
});
const list = found => ({ sort: () => list(found), lean: async () => found });
stub('../models/Pack', {
    find: q => list(packs.filter(p => matches(p, q))),
    exists: async q => packs.some(p => matches(p, q)),
    findById: async id => packs.find(p => p._id === String(id)) || null,
    create: async f => { const p = { _id: String(packs.length + 1).padStart(24, '0'), revision: 1, roles: [], mirrorAll: false, save: async () => { }, ...f }; packs.push(p); return p; },
    deleteOne: async q => { packs.splice(packs.findIndex(p => p._id === q._id), 1); },
});
const mongoose = require('mongoose');
mongoose.connection.db = { collection: () => ({ findOne: async q => ({ _id: q._id, length: 1 }) }) };
mongoose.mongo.GridFSBucket = class { async delete() { } };

const express = require('express');
const { signToken } = require('../middleware/auth');
const packMirror = require('../lib/packMirror');
const routes = require('../routes/packs');

const sha1 = text => crypto.createHash('sha1').update(text).digest('hex');
const cf = body => ({ title: body, sha1: sha1(body), size: body.length, url: `https://edge.forgecdn.net/files/${body}`, source: 'curseforge', projectId: '1' });
const acik = { title: 'acik', sha1: sha1('acik'), size: 4, url: 'https://cdn.modrinth.com/data/acik', source: 'modrinth', projectId: 'mr' };
const elle = { ...cf('elle'), manual: true, url: 'https://www.curseforge.com/minecraft/mc-mods/elle' };

test('test paketinin tüm modları kopyalanır; paketi ve kopyaları yalnızca yayınlayan alır', async t => {
    const real = global.fetch;
    global.fetch = async (url, options) => {
        if (url.startsWith('http://127.0.0.1')) return real(url, options);
        if (url.startsWith('https://api.modrinth.com/')) return { ok: true, url, json: async () => [{ id: 'mr', license: { id: 'MIT' } }] };
        return { ok: true, url, body: new Response(url.split('/').pop()).body };
    };
    const app = express().use(express.json()).use('/packs', routes);
    const server = await new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => { server.close(); global.fetch = real; fs.rmSync(root, { recursive: true, force: true }); });
    const call = async (who, url, method = 'GET', body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/packs${url}`, {
            method, body: body && JSON.stringify(body),
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + signToken(users[who]) },
        });
        const text = await r.text();
        return { status: r.status, text, cache: r.headers.get('cache-control'), json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    const settled = () => packMirror.sync(() => Promise.resolve(packs), ['https://edge.forgecdn.net/', 'https://cdn.modrinth.com/']);
    const publish = (who, extra) => call(who, '', 'POST', { name: 'P', mcVersion: '1.21.1', loader: 'fabric', loaderVersion: '0.16.0', overridesFileId: '0'.repeat(24), ...extra });
    const blob = (who, body) => call(who, `/blob/${sha1(body)}`);
    const mirrored = pack => pack.mods.filter(m => m.mirrored).map(m => m.title);

    // Kutu işaretlenmeden hiçbir şey değişmez
    const normal = (await publish('sahip', { mods: [cf('sakli'), acik], roles: [] })).json;
    await settled();
    assert.equal(normal.mirrorAll, false);
    assert.deepEqual(mirrored((await call('sahip', `/${normal.id}`)).json), ['acik']);
    assert.equal((await blob('sahip', 'sakli')).status, 404);

    const own = (await publish('sahip', { mods: [cf('sakli'), cf('ozel'), acik, elle], mirrorAll: true, roles: 'author' })).json;
    await settled();
    assert.equal(own.mirrorAll, true);
    assert.deepEqual(mirrored((await call('sahip', `/${own.id}`)).json), ['sakli', 'ozel', 'acik'], 'elle indirilen kopyalanmaz');
    const mine = await blob('sahip', 'sakli');
    assert.deepEqual([mine.status, mine.text, mine.cache], [200, 'sakli', 'private, no-store']);

    for (const who of ['admin', 'oyuncu']) {
        assert.deepEqual((await call(who, '')).json.map(p => p.id), [normal.id], who);
        assert.equal((await call(who, `/${own.id}`)).status, 404);
        assert.equal((await call(who, `/${own.id}/overrides`)).status, 404);
        assert.equal((await blob(who, 'sakli')).status, 404, `${who} özel kopyayı indiremez`);
        assert.equal((await blob(who, 'acik')).status, 200);
        assert.deepEqual(mirrored((await call(who, `/${normal.id}`)).json), ['acik'], 'kopya başka pakette de duyurulmaz');
    }
    assert.equal((await call('sahip', '')).json.length, 2);
    assert.equal((await publish('admin', { id: own.id, mods: [] })).status, 404);
    assert.equal((await call('admin', `/${own.id}`, 'DELETE')).status, 404);
    assert.equal((await call('sahip', `/${own.id}/roles`, 'PUT', { roles: [] })).status, 400);

    // Alan gönderilmeyen güncelleme (tek tıkla güncelle) test paketi olarak kalır
    assert.equal((await publish('sahip', { id: own.id, mods: [cf('ozel')] })).json.mirrorAll, true);
    await settled();
    assert.equal((await blob('sahip', 'sakli')).status, 404, 'paketten çıkan kopya silinir');
    assert.equal((await blob('sahip', 'ozel')).status, 200);

    // Başkalarına açmak için kimlerin göreceği seçilmeli; açılınca özel kopyalar silinir
    assert.equal((await publish('sahip', { id: own.id, mods: [cf('ozel')], mirrorAll: false })).status, 400);
    assert.equal((await publish('sahip', { id: own.id, mods: [cf('ozel')], mirrorAll: false, roles: [] })).json.mirrorAll, false);
    await settled();
    assert.equal(packMirror.hasFull(sha1('ozel')), false);
    assert.equal((await call('oyuncu', `/${own.id}`)).status, 200);
});
