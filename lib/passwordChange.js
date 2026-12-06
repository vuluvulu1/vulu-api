/**
 * Şifre değişimi (POST /users/me/password). Hesabın diğer bütün oturumları kapanır (tokenVersion artar); değiştiren
 * kişiye yeni oturum token'ı, `refresh: true` istendiyse (Rust launcher) yeni yenileme token'ı da verilir. Yenileme
 * token'ı artıştan SONRA verilir, yoksa yeni tokenVersion'la tutmaz.
 *
 * @param deps { compare(plain, hash), hash(plain), setFields(user, fields), cleanup(user), signToken(user), refreshTokens }
 * @returns { status, body }
 */
async function changePassword(user, body, deps) {
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (!currentPassword || !newPassword) return { status: 400, body: { error: 'Mevcut ve yeni şifre gerekli.' } };
    if (newPassword.length < 6 || newPassword.length > 72)
        return { status: 400, body: { error: 'Yeni şifre 6-72 karakter olmalı.' } };
    if (!(await deps.compare(currentPassword, user.passwordHash)))
        return { status: 400, body: { error: 'Mevcut şifre yanlış.' } };

    await deps.setFields(user, {
        passwordHash: await deps.hash(newPassword),
        tokenVersion: (user.tokenVersion || 0) + 1,
    });
    await deps.cleanup(user);
    const out = { success: true, token: deps.signToken(user) };
    if (body.refresh === true) out.refreshToken = await deps.refreshTokens.issue(user);
    return { status: 200, body: out };
}

module.exports = { changePassword };
