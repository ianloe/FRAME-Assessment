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

describe('H2: Trusted proxy IP handling, MFA lockout, and TOTP replay protection', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const password = 'StrongTestPass2026!@#';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const lockoutEmail = `h2-lockout-${suffix}@frame.local`;
  const replayEmail = `h2-replay-${suffix}@frame.local`;
  let lockoutSecretBase32 = '';
  let replaySecretBase32 = '';

  before(async () => {
    await runMigrations();
    app = await buildApp();
    const passHash = await hashPassword(password);

    const createEnrolledAdmin = async (email: string, name: string) => {
      const [user] = await db
        .insert(schema.users)
        .values({ email, name, role: 'admin', isReviewer: false, passwordHash: passHash, isActive: true })
        .returning();
      const secret = new OTPAuth.Secret({ size: 20 });
      const { encryptedSecret, keyVersion } = encryptTotpSecret(secret.base32);
      await db.insert(schema.totpSecrets).values({
        userId: user.id,
        encryptedSecret,
        keyVersion,
        verified: true
      });
      return secret.base32;
    };

    lockoutSecretBase32 = await createEnrolledAdmin(lockoutEmail, 'H2 Lockout');
    replaySecretBase32 = await createEnrolledAdmin(replayEmail, 'H2 Replay');
  });

  it('does not allow rotating X-Forwarded-For to bypass rate limits', async () => {
    let saw429 = false;
    for (let i = 0; i < 15; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: {
          'x-forwarded-for': `203.0.113.${i + 1}`
        },
        payload: { email: `nonexistent-${i}@frame.local`, password: 'WrongPassword123!' }
      });
      if (res.statusCode === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'Rotating X-Forwarded-For must not bypass login rate limit');
  });

  it('locks account MFA verification after repeated wrong TOTP codes', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.10',
      payload: { email: lockoutEmail, password }
    });
    assert.equal(loginRes.statusCode, 200);
    const cookie = extractCookie(loginRes.headers['set-cookie']);
    const csrf = loginRes.json().csrfToken as string;

    for (let i = 0; i < 5; i++) {
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/auth/mfa/totp/verify',
        remoteAddress: `198.51.100.${20 + i}`,
        headers: { cookie, 'x-csrf-token': csrf },
        payload: { code: '000000' }
      });
      assert.ok([400, 401, 429].includes(badRes.statusCode));
    }

    // Even a valid TOTP code must now be rejected with 429 due to per-account MFA lockout
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(lockoutSecretBase32)
    });
    const lockedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      remoteAddress: '198.51.100.99',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: totp.generate() }
    });
    assert.equal(lockedRes.statusCode, 429);
  });

  it('rejects reuse of an already-accepted TOTP code', async () => {
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(replaySecretBase32)
    });
    const code = totp.generate();

    const login1 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.101',
      payload: { email: replayEmail, password }
    });
    assert.equal(login1.statusCode, 200);
    const cookie1 = extractCookie(login1.headers['set-cookie']);
    const csrf1 = login1.json().csrfToken as string;

    const firstVerify = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      remoteAddress: '198.51.100.101',
      headers: { cookie: cookie1, 'x-csrf-token': csrf1 },
      payload: { code }
    });
    assert.equal(firstVerify.statusCode, 200);

    // Second login and attempt to replay the exact same TOTP code
    const login2 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.102',
      payload: { email: replayEmail, password }
    });
    assert.equal(login2.statusCode, 200);
    const cookie2 = extractCookie(login2.headers['set-cookie']);
    const csrf2 = login2.json().csrfToken as string;

    const replayVerify = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      remoteAddress: '198.51.100.102',
      headers: { cookie: cookie2, 'x-csrf-token': csrf2 },
      payload: { code }
    });
    assert.notEqual(replayVerify.statusCode, 200, 'Reused TOTP code must be rejected');
  });
});
