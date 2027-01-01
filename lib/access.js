const Role = require('../models/Role');

// Paketlerin rollere göre görünürlüğü. Rolü olmayan paket herkese açıktır; adminler her paketi görür.
// İstisna: test paketini (mirrorAll) yalnızca yayınlayan görür, öbür adminler de göremez.

/** Kullanıcı bu paketi görebilir mi? */
function canSeePack(user, pack) {
    if (!user || !pack) return false;
    if (pack.mirrorAll) return pack.author === user.username;
    if (user.isAdmin) return true;
    const roles = pack.roles || [];
    if (!roles.length) return true;
    const mine = new Set((user.roles || []).map(String));
    return roles.some(r => mine.has(String(r)));
}

/** Kullanıcının görebildiği paketler için MongoDB sorgusu. */
function visiblePacksQuery(user) {
    const open = { mirrorAll: { $ne: true } };
    if (!user || !user.isAdmin) open.$or = [{ roles: { $exists: false } }, { roles: { $size: 0 } }, { roles: { $in: (user && user.roles) || [] } }];
    return { $or: [open, { mirrorAll: true, author: (user && user.username) || null }] };
}

/** Rol kimliğinden { id, name, color }'a; profillerde rozet olarak gösterilir. */
async function roleMap() {
    const roles = await Role.find().sort({ createdAt: 1 }).lean();
    return new Map(roles.map(r => [String(r._id), { id: String(r._id), name: r.name, color: r.color }]));
}

const rolesOf = (user, map) => (user.roles || []).map(id => map.get(String(id))).filter(Boolean);

module.exports = { canSeePack, visiblePacksQuery, roleMap, rolesOf };
