import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';
import { DEFAULT_SECURITY_POLICY, getSetting, setSetting, type SecurityPolicy } from '../services/settings.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('M4: Challenge enrolled users even when MFA is optional, and require MFA for step-up', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const pass = 'StrongTestPass2026!@#';
  const totpUserEmail = `m4-totp-${suffix}@frame.local`;
  const passkeyOnlyUserEmail = `m4-pk-${suffix}@frame.local`;

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const passHash = await hashPassword(pass);

    // 1. User with TOTP enrolled
    const [u1] = await db
      .insert(schema.users)
      .values({ email: totpUserEmail, name: 'M4 TOTP User', role: 'user', passwordHash: passHash, isActive: true })
      .returning();
    const secret = new OTPAuth.Secret({ size: 20 });
    const enc = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: u1.id,
      encryptedSecret: enc.encryptedSecret,
      keyVersion: enc.keyVersion,
      verified: true
    });

    // 2. User with passkey only (no TOTP)
    const [u2] = await db
      .insert(schema.users)
      .values({ email: passkeyOnlyUserEmail, name: 'M4 PK User', role: 'user', passwordHash: passHash, isActive: true })
      .returning();
    await db.insert(schema.webauthnCredentials).values({
      userId: u2.id,
      credentialId: `m4-cred-${suffix}`,
      publicKey: Buffer.from('test-pk').toString('base64url'),
      counter: 0,
      transports: ['internal'],
      friendlyName: 'Test Passkey',
      deviceType: 'singleDevice',
      backedUp: false
    });
  });

  it('challenges an enrolled non-admin user at password login even when mfaRequiredForAll is false', async () => {
    const prevPolicy = await getSetting<SecurityPolicy>('security_policy', DEFAULT_SECURITY_POLICY);
    try {
      await setSetting('security_policy', { ...prevPolicy, mfaRequiredForAll: false });

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: totpUserEmail, password: pass }
      });
      assert.equal(loginRes.statusCode, 200);
      assert.equal(loginRes.json().mfaVerified, false, 'Enrolled user must have mfaVerified=false at password login');

      const cookie = extractCookie(loginRes.headers['set-cookie']);
      const systemsRes = await app.inject({
        method: 'GET',
        url: '/api/ai-systems',
        headers: { cookie }
      });
      assert.equal(systemsRes.statusCode, 403);
    } finally {
      await setSetting('security_policy', prevPolicy);
    }
  });

  it('rejects password-only step-up for a passkey-only user without TOTP and exposes passkey step-up options', async () => {
    const prevPolicy = await getSetting<SecurityPolicy>('security_policy', DEFAULT_SECURITY_POLICY);
    try {
      // Simulate a session that already passed MFA (e.g. via passkey login)
      const [u2] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.email, passkeyOnlyUserEmail))
        .limit(1);

      const { createSession } = await import('../middleware/auth.js');
      let sessionCookie = '';
      let csrf = '';
      // Create a full MFA-verified session directly for u2
      const fakeReply = {
        setCookie: (_name: string, value: string) => {
          sessionCookie = `frame_session=${value}`;
        }
      } as unknown as Parameters<typeof createSession>[0]['reply'];
      const created = await createSession({
        userId: u2.id,
        mfaVerified: true,
        authMethod: 'passkey',
        ipAddress: '127.0.0.1',
        userAgent: 'test',
        reply: fakeReply
      });
      csrf = created.csrfSecret;

      const pwStepUpRes = await app.inject({
        method: 'POST',
        url: '/api/auth/step-up/verify',
        headers: { cookie: sessionCookie, 'x-csrf-token': csrf },
        payload: { password: pass }
      });
      assert.equal(pwStepUpRes.statusCode, 400, 'Password-only step-up must be rejected when user has no TOTP');

      const pkOptsRes = await app.inject({
        method: 'POST',
        url: '/api/auth/step-up/passkey/options',
        headers: { cookie: sessionCookie, 'x-csrf-token': csrf }
      });
      assert.equal(pkOptsRes.statusCode, 200, 'Passkey step-up options endpoint must exist and return 200');
      assert.ok(pkOptsRes.json().challenge);
    } finally {
      await setSetting('security_policy', prevPolicy);
    }
  });
});
