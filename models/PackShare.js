const mongoose = require('mongoose');

// Arkadaşa gönderilen paket: bir kullanıcının kendi paketinin kurulum listesi (CurseForge/Modrinth modları sabit
// adresleriyle) ve ayar dosyalarının zip'i. Yalnızca gönderen ve alıcı görebilir; 30 gün sonra silinir.
const modSchema = new mongoose.Schema({
    source: { type: String, enum: ['modrinth', 'curseforge'], default: 'modrinth' },
    projectId: String,
    versionId: String,
    title: String,
    versionNumber: String,
    type: { type: String, default: 'mod' },
    file: String,
    iconUrl: String,
    url: String,
    sha1: String,
    sha512: String,
    size: Number,
    manual: Boolean,
}, { _id: false });

const packShareSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },
    recipient: { type: String, required: true, index: true },
    name: { type: String, required: true, maxlength: 40 },
    mcVersion: { type: String, required: true },
    loader: { type: String, required: true },
    loaderVersion: { type: String, default: null },
    recommendedRamGb: { type: Number, default: 8 },
    mods: { type: [modSchema], default: [] },
    overridesFileId: { type: mongoose.Schema.Types.ObjectId, required: true },
    overridesSize: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: true },
});

module.exports = mongoose.model('PackShare', packShareSchema, 'packshares');
