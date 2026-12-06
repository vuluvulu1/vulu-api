const mongoose = require('mongoose');

// Launcher yenileme token'ı (bkz. lib/refreshTokens.js). Token'ın kendisi değil SHA-256'sı saklanır; süresi dolan kayıt
// kendiliğinden silinir. Kullanılmış token da süresi dolana kadar durur: tekrar gelirse çalınmış sayılır.
const refreshTokenSchema = new mongoose.Schema({
    tokenHash: { type: String, required: true, unique: true },
    username: { type: String, required: true, index: true },
    family: { type: String, required: true, index: true },
    tokenVersion: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, expires: 0 },
    usedAt: { type: Date, default: null },
});

module.exports = mongoose.model('RefreshToken', refreshTokenSchema);
