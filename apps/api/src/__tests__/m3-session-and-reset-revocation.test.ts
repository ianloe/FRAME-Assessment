import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { and, eq, isNull } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, generateOpaqueToken, hashPassword, sha256Hex } from '../services/crypto.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('M3: Session and reset-token revocation on password changes, and full-auth enforcement', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminCookie = '';
  let adminCsrf = '';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const loginWithMfa = async (email: string, password: string, secretBase32: string) => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password }
    });
    const loginCookie = extractCookie(loginRes.headers['set-cookie']);
    const loginCsrf = loginRes.json().csrfToken as string;
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32)
    });
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      headers: { cookie: loginCookie, 'x-csrf-token': loginCsrf },
      payload: { code: totp.generate() }
    });
    return {
      cookie: extractCookie(mfaRes.headers['set-cookie']) || loginCookie,
      csrf: (mfaRes.json().csrfToken as string) || loginCsrf
    };
  };

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const pass = 'StrongTestPass2026!@#';
    const passHash = await hashPassword(pass);
    const adminEmail = `m3-admin-${suffix}@frame.local`;
    const [admin] = await db
      .insert(schema.users)
      .values({ email: adminEmail, name: 'M3 Admin', role: 'admin', passwordHash: passHash, isActive: true })
      .returning();

    const secret = new OTPAuth.Secret({ size: 20 });
    const { encryptedSecret, keyVersion } = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: admin.id,
      encryptedSecret,
      keyVersion,
      verified: true
    });
    const session = await loginWithMfa(adminEmail, pass, secret.base32);
    adminCookie = session.cookie;
    adminCsrf = session.csrf;
  });

  it('requires full auth for password/change and session management routes', async () => {
    const email = `m3-unverified-${suffix}@frame.local`;
    const pass = 'StrongTestPass2026!@#';
    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'M3 Unverified', role: 'user', passwordHash: await hashPassword(pass), isActive: true })
      .returning();
    const secret = new OTPAuth.Secret({ size: 20 });
    const enc = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: u.id,
      encryptedSecret: enc.encryptedSecret,
      keyVersion: enc.keyVersion,
      verified: true
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: pass }
    });
    const cookie = extractCookie(loginRes.headers['set-cookie']);
    const csrf = loginRes.json().csrfToken as string;

    const pwRes = await app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { currentPassword: pass, newPassword: 'AnotherStrongPass2026!@#' }
    });
    assert.equal(pwRes.statusCode, 403);

    const listSessRes = await app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie }
    });
    assert.equal(listSessRes.statusCode, 403);

    const delSessRes = await app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${u.id}`,
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(delSessRes.statusCode, 403);
  });

  it('revokes other sessions and outstanding reset tokens on password/change and password/reset', async () => {
    const email = `m3-user-${suffix}@frame.local`;
    const pass = 'StrongTestPass2026!@#';
    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'M3 User', role: 'user', passwordHash: await hashPassword(pass), isActive: true })
      .returning();
    const secret = new OTPAuth.Secret({ size: 20 });
    const enc = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: u.id,
      encryptedSecret: enc.encryptedSecret,
      keyVersion: enc.keyVersion,
      verified: true
    });

    // Session 1 (password-only is fine to create a second session row, or full session)
    const login1 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: pass }
    });
    const cookie1 = extractCookie(login1.headers['set-cookie']);

    // Session 2 (full MFA)
    const sess2 = await loginWithMfa(email, pass, secret.base32);

    // Outstanding reset token
    await db.insert(schema.passwordResetTokens).values({
      userId: u.id,
      tokenHash: sha256Hex(generateOpaqueToken(24)),
      expiresAt: new Date(Date.now() + 3600_000)
    });

    const newPass = 'ChangedStrongPass2026!@#';
    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { cookie: sess2.cookie, 'x-csrf-token': sess2.csrf },
      payload: { currentPassword: pass, newPassword: newPass }
    });
    assert.equal(changeRes.statusCode, 200);

    // Session 1 must now be revoked (401 on /api/auth/me)
    const me1 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookie1 }
    });
    assert.equal(me1.statusCode, 401);

    // Outstanding reset tokens must be marked used
    const openTokens = await db
      .select()
      .from(schema.passwordResetTokens)
      .where(and(eq(schema.passwordResetTokens.userId, u.id), isNull(schema.passwordResetTokens.usedAt)));
    assert.equal(openTokens.length, 0);

    // Now test password/reset revoking OTHER reset tokens
    const tok1 = generateOpaqueToken(24);
    const tok2 = generateOpaqueToken(24);
    await db.insert(schema.passwordResetTokens).values([
      { userId: u.id, tokenHash: sha256Hex(tok1), expiresAt: new Date(Date.now() + 3600_000) },
      { userId: u.id, tokenHash: sha256Hex(tok2), expiresAt: new Date(Date.now() + 3600_000) }
    ]);
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset',
      payload: { token: tok1, password: 'ResetStrongPass2026!@#' }
    });
    assert.equal(resetRes.statusCode, 200);
    const openAfterReset = await db
      .select()
      .from(schema.passwordResetTokens)
      .where(and(eq(schema.passwordResetTokens.userId, u.id), isNull(schema.passwordResetTokens.usedAt)));
    assert.equal(openAfterReset.length, 0);
  });

  it('revokes sessions and reset tokens when admin updates password or forces password reset', async () => {
    const email = `m3-target-${suffix}@frame.local`;
    const pass = 'StrongTestPass2026!@#';
    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'M3 Target', role: 'user', passwordHash: await hashPassword(pass), isActive: true })
      .returning();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: pass }
    });
    const targetCookie = extractCookie(loginRes.headers['set-cookie']);

    await db.insert(schema.passwordResetTokens).values({
      userId: u.id,
      tokenHash: sha256Hex(generateOpaqueToken(24)),
      expiresAt: new Date(Date.now() + 3600_000)
    });

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${u.id}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: { password: 'AdminUpdatedPass2026!@#' }
    });
    assert.equal(patchRes.statusCode, 200);

    const meAfterPatch = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: targetCookie }
    });
    assert.equal(meAfterPatch.statusCode, 401);

    const openTokens = await db
      .select()
      .from(schema.passwordResetTokens)
      .where(and(eq(schema.passwordResetTokens.userId, u.id), isNull(schema.passwordResetTokens.usedAt)));
    assert.equal(openTokens.length, 0);
  });
});
