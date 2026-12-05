import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('C1: MFA factor enrolment and replacement protection', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const password = 'StrongTestPass2026!@#';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const enrolledEmail = `c1-enrolled-${suffix}@frame.local`;
  const enrolledEmail2 = `c1-enrolled2-${suffix}@frame.local`;
  let enrolledSecretBase32 = '';
  let enrolledSecret2Base32 = '';
  const freshEmail = `c1-fresh-${suffix}@frame.local`;

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const passHash = await hashPassword(password);

    const createUser = async (email: string, name: string, role: string) => {
      const [created] = await db
        .insert(schema.users)
        .values({ email, name, role, isReviewer: false, passwordHash: passHash, isActive: true })
        .returning();
      return created;
    };

    // Admin user so mfaRequiredForAll or admin MFA is active, or regular user with TOTP enrolled
    const enrolledUser = await createUser(enrolledEmail, 'C1 Enrolled', 'admin');
    const secret = new OTPAuth.Secret({ size: 20 });
    enrolledSecretBase32 = secret.base32;
    const { encryptedSecret, keyVersion } = encryptTotpSecret(enrolledSecretBase32);
    await db.insert(schema.totpSecrets).values({
      userId: enrolledUser.id,
      encryptedSecret,
      keyVersion,
      verified: true
    });

    const enrolledUser2 = await createUser(enrolledEmail2, 'C1 Enrolled 2', 'admin');
    const secret2 = new OTPAuth.Secret({ size: 20 });
    enrolledSecret2Base32 = secret2.base32;
    const enc2 = encryptTotpSecret(enrolledSecret2Base32);
    await db.insert(schema.totpSecrets).values({
      userId: enrolledUser2.id,
      encryptedSecret: enc2.encryptedSecret,
      keyVersion: enc2.keyVersion,
      verified: true
    });

    await createUser(freshEmail, 'C1 Fresh', 'user');
  });

  it('blocks a password-only session on an enrolled account with 403 on all four routes and preserves the old factor', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: enrolledEmail, password }
    });
    assert.equal(loginRes.statusCode, 200);
    const cookie = extractCookie(loginRes.headers['set-cookie']);
    const csrf = loginRes.json().csrfToken as string;
    assert.equal(loginRes.json().mfaVerified, false);

    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/setup',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(setupRes.statusCode, 403);

    const verifySetupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify-setup',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: '123456' }
    });
    assert.equal(verifySetupRes.statusCode, 403);

    const passkeyOptsRes = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/register/options',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(passkeyOptsRes.statusCode, 403);

    const passkeyVerifyRes = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/register/verify',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { response: {}, friendlyName: 'Attacker Key' }
    });
    assert.equal(passkeyVerifyRes.statusCode, 403);

    // Old TOTP factor must still work
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledSecretBase32)
    });
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: totp.generate() }
    });
    assert.equal(mfaRes.statusCode, 200);
  });

  it('allows first-time TOTP enrolment when the account has no factor', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: freshEmail, password }
    });
    assert.equal(loginRes.statusCode, 200);
    const cookie = extractCookie(loginRes.headers['set-cookie']);
    const csrf = loginRes.json().csrfToken as string;

    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/setup',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(setupRes.statusCode, 200);
    const { manualKey } = setupRes.json() as { manualKey: string };

    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(manualKey)
    });
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify-setup',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: totp.generate() }
    });
    assert.equal(verifyRes.statusCode, 200);
  });

  it('allows a fully verified user with step-up to initiate TOTP replacement without breaking the old secret until verified, and to request passkey options', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: enrolledEmail2, password }
    });
    assert.equal(loginRes.statusCode, 200);
    let cookie = extractCookie(loginRes.headers['set-cookie']);
    let csrf = loginRes.json().csrfToken as string;

    const oldTotp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledSecret2Base32)
    });

    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: oldTotp.generate() }
    });
    assert.equal(mfaRes.statusCode, 200);
    cookie = extractCookie(mfaRes.headers['set-cookie']) || cookie;
    csrf = (mfaRes.json().csrfToken as string) || csrf;

    // Step-up is recent from totp/verify, so totp/setup and passkey/register/options should succeed
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/setup',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(setupRes.statusCode, 200);
    const { manualKey: pendingKey } = setupRes.json() as { manualKey: string };
    assert.notEqual(pendingKey, enrolledSecret2Base32);

    // Before verify-setup is called, the old TOTP secret must still be active in DB
    const [enrolledUser] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, enrolledEmail2))
      .limit(1);
    const [totpRow] = await db
      .select()
      .from(schema.totpSecrets)
      .where(eq(schema.totpSecrets.userId, enrolledUser.id))
      .limit(1);
    assert.equal(totpRow.verified, true);

    const passkeyOptsRes = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/register/options',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(passkeyOptsRes.statusCode, 200);
  });
});
