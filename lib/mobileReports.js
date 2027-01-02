const crypto = require('crypto');

// vulu mobil'in deneme raporları: oyun kapanınca telefondaki başlatıcı Paylaş raporunun aynısını gönderir.
// Okumak için sunucuya ilk gösterilen okuma anahtarı gerekir (yalnızca SHA-256'sı saklanır).

const MAX_BYTES = 2 * 1024 * 1024;
const HEADER = /^vulu mobil \S+ — deneme raporu/;
const MIN_TOKEN = 20;

function acceptable(text) {
    return typeof text === 'string' && HEADER.test(text) && Buffer.byteLength(text, 'utf8') <= MAX_BYTES;
}

/** Raporun ilk satırlarından sürüm, telefon ve seçilen paket. */
function describe(text) {
    const lines = String(text).split('\n', 12);
    const field = prefix => (lines.find(l => l.startsWith(prefix)) || '').slice(prefix.length).trim();
    const m = /^vulu mobil (\S+) —/.exec(lines[0] || '');
    return { version: m ? m[1] : '', device: field('Telefon:'), choice: field('Seçim:') };
}

const hash = token => crypto.createHash('sha256').update(String(token)).digest('hex');

/** Saklı özet yokken gelen anahtar kaydedilir; varken yalnızca aynısı kabul edilir. */
function claimDecision(storedHash, token) {
    if (typeof token !== 'string' || token.length < MIN_TOKEN) return 'too-short';
    if (!storedHash) return 'store';
    return tokenMatches(storedHash, token) ? 'same' : 'taken';
}

function tokenMatches(storedHash, token) {
    if (!storedHash || typeof token !== 'string' || !token) return false;
    const a = Buffer.from(storedHash, 'hex');
    const b = Buffer.from(hash(token), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { MAX_BYTES, MIN_TOKEN, acceptable, describe, hash, claimDecision, tokenMatches };
