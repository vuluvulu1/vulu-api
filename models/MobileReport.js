const mongoose = require('mongoose');

// vulu mobil deneme raporu (metnin kendisi). 30 gün sonra kendiliğinden silinir; en yeni 50 tanesi kalır.
const mobileReportSchema = new mongoose.Schema({
    text: { type: String, required: true },
    size: { type: Number, required: true },
    version: { type: String, default: '' },
    device: { type: String, default: '' },
    choice: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 30 * 24 * 60 * 60, index: true },
});

module.exports = mongoose.model('MobileReport', mobileReportSchema);
