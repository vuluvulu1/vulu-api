const mongoose = require('mongoose');

// Oyun içi sohbetin satırları (lib/mcchat.js): launcher'ın Sunucular sayfasında eski mesajlar da görünsün, API yeniden
// başlayınca geçmiş kaybolmasın. 90 gün sonra kendiliğinden silinir.
const chatMessageSchema = new mongoose.Schema({
    seq: { type: Number, required: true, unique: true },
    at: { type: Date, required: true, expires: 60 * 60 * 24 * 90 },
    kind: { type: String, enum: ['chat', 'join', 'leave', 'server', 'launcher'], required: true },
    name: { type: String, default: '' },
    text: { type: String, default: '' },
});

module.exports = mongoose.model('ChatMessage', chatMessageSchema, 'chatmessages');
