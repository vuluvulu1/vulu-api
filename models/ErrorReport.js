const mongoose = require('mongoose');

// Launcher'ın izin verenlerden gelen hata raporları. Kimden geldiği (hesap, IP) bilerek saklanmaz.
const errorReportSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true }, // lib/errorReports.js fingerprint
    kind: { type: String, required: true },
    message: { type: String, required: true },
    // Son örneğin ayrıntıları
    context: { type: [String], default: [] },
    platform: { type: String, default: '' },
    game: { type: String, default: '' },
    lastVersion: { type: String, default: '' },
    versions: { type: [String], default: [] },
    count: { type: Number, default: 0 },
    status: { type: String, enum: ['open', 'done'], default: 'open', index: true },
    firstAt: { type: Date },
    // 90 gündür görülmeyen hata kendiliğinden silinir
    lastAt: { type: Date, index: { expireAfterSeconds: 90 * 24 * 60 * 60 } },
});

module.exports = mongoose.model('ErrorReport', errorReportSchema);
