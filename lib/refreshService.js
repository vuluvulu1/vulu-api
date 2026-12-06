const User = require('../models/User');
const RefreshToken = require('../models/RefreshToken');
const { createRefreshService, mongoStore } = require('./refreshTokens');

/** Uygulamanın tek yenileme token'ı servisi (auth ve şifre değişimi paylaşır). */
module.exports = createRefreshService({
    store: mongoStore(RefreshToken),
    findUser: username => User.findOne({ username }).select('username isActive isAdmin tokenVersion').lean(),
});
