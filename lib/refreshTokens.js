const crypto = require('crypto');

/**
 * Launcher'ın yenileme token'ları: launcher şifreyi saklamadan oturumu sürdürür. Token opaktır; veritabanında yalnız
 * SHA-256'sı durur. Her kullanımda yenisiyle değişir (rotasyon) ve eskisi "kullanıldı" olarak 90 gün saklanır: aynı token
 * ikinci kez gelirse çalınmış sayılır ve o girişten türeyen bütün token'lar (aile) silinir. Şifre değişince
 * (tokenVersion) ya da hesap kapanınca aile geçersizdir. Ömür her yenilemede baştan başlar (kayan 90 gün).
 */
const LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

const hash = token => crypto.createHash('sha256').update(String(token)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

/**
 * @param store { insert(doc), findByHash(hash), markUsed(id, at) → bool (yalnız kullanılmamışsa), unmarkUsed(id),
 *   deleteFamily(family) }
 * @param findUser async (username) → kullanıcı ya da null
 */
function createRefreshService({ store, findUser, now = () => Date.now() }) {
    async function issue(user, family = crypto.randomUUID()) {
        const token = newToken();
        const at = now();
        await store.insert({
            tokenHash: hash(token),
            username: user.username,
            family,
            tokenVersion: user.tokenVersion || 0,
            createdAt: new Date(at),
            expiresAt: new Date(at + LIFETIME_MS),
            usedAt: null,
        });
        return token;
    }

    /** Sonuç: { ok: true, user, refreshToken } ya da { ok: false, reason: 'invalid' | 'reused' | 'disabled' }. */
    async function rotate(token) {
        if (typeof token !== 'string' || token.length === 0 || token.length > 200) return { ok: false, reason: 'invalid' };
        const rec = await store.findByHash(hash(token));
        if (!rec) return { ok: false, reason: 'invalid' };
        const fail = async reason => { await store.deleteFamily(rec.family); return { ok: false, reason }; };
        if (rec.usedAt) return fail('reused');
        if (new Date(rec.expiresAt).getTime() <= now()) return fail('invalid');
        const user = await findUser(rec.username);
        if (!user || !user.isActive) return fail('disabled');
        if ((user.tokenVersion || 0) !== rec.tokenVersion) return fail('invalid');
        // Aynı token'la eşzamanlı iki istekten yalnız biri geçer; ikincisi çalınma gibi ele alınır
        if (!(await store.markUsed(rec._id, new Date(now())))) return fail('reused');
        // Yeni token yazılamazsa (veritabanı hatası) işaret geri alınır: istemci eskisini tutuyor, sonraki deneme
        // çalınma sayılmamalı
        try {
            return { ok: true, user, refreshToken: await issue(user, rec.family) };
        } catch (e) {
            await store.unmarkUsed(rec._id).catch(() => {});
            throw e;
        }
    }

    async function revoke(token) {
        if (typeof token !== 'string' || !token) return;
        const rec = await store.findByHash(hash(token));
        if (rec) await store.deleteFamily(rec.family);
    }

    return { issue, rotate, revoke };
}

/** Mongoose modeli üzerinde depo. */
function mongoStore(Model) {
    return {
        insert: doc => Model.create(doc),
        findByHash: tokenHash => Model.findOne({ tokenHash }).lean(),
        markUsed: async (_id, at) => (await Model.updateOne({ _id, usedAt: null }, { $set: { usedAt: at } })).modifiedCount === 1,
        unmarkUsed: _id => Model.updateOne({ _id }, { $set: { usedAt: null } }),
        deleteFamily: family => Model.deleteMany({ family }),
    };
}

module.exports = { createRefreshService, mongoStore, LIFETIME_MS };
