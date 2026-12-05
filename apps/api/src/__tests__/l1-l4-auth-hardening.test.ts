import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';
import { config } from '../config.js';

function extractCookieHeader(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  return arr[0] ?? '';
}

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  return extractCookieHeader(setCookieHeader).split(';')[0] ?? '';
}

describe('L1-L4: WebAuthn RP pinning, Secure cookie on createSession, 10-char recovery codes, login enumeration', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const pass = 'StrongTestPass2026!@#';
  const email = `l14-user-${suffix}@frame.local`;
  let secretBase32 = '';

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'L1-4 User', role: 'user', passwordHash: await hashPassword(pass), isActive: true })
      .returning();
    const secret = new OTPAuth.Secret({ size: 20 });
    secretBase32 = secret.base32;
    const enc = encryptTotpSecret(secretBase32);
    await db.insert(schema.totpSecrets).values({
      userId: u.id,
      encryptedSecret: enc.encryptedSecret,
      keyVersion: enc.keyVersion,
      verified: true
    });
  });

  it('L1: pins WebAuthn rpID and does not derive it from spoofed request headers', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/passkey/login/options',
      headers: {
        origin: 'https://evil.attacker.com',
        host: 'evil.attacker.com',
        'x-forwarded-host': 'evil.attacker.com'
      }
    });
    assert.equal(res.statusCode, 200);
    assert.notEqual(res.json().rpId, 'evil.attacker.com');
    assert.equal(res.json().rpId, config.webauthnRpId);
  });

  it('L2: sets Secure flag on initial session cookie behind a trusted TLS proxy', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '172.18.0.2',
      headers: {
        'x-forwarded-proto': 'https'
      },
      payload: { email, password: pass }
    });
    assert.equal(res.statusCode, 200);
    const setCookie = extractCookieHeader(res.headers['set-cookie']);
    assert.equal(setCookie.toLowerCase().includes('secure'), true, `Expected Secure flag in: ${setCookie}`);
  });

  it('L3: generates recovery codes with full 10 alphanumeric characters (XXXXX-XXXXX)', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.51',
      payload: { email, password: pass }
    });
    let cookie = extractCookie(loginRes.headers['set-cookie']);
    let csrf = loginRes.json().csrfToken as string;

    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32)
    });
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      remoteAddress: '198.51.100.51',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { code: totp.generate() }
    });
    assert.equal(mfaRes.statusCode, 200);
    cookie = extractCookie(mfaRes.headers['set-cookie']) || cookie;
    csrf = (mfaRes.json().csrfToken as string) || csrf;

    const regenRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/recovery/regenerate',
      remoteAddress: '198.51.100.51',
      headers: { cookie, 'x-csrf-token': csrf }
    });
    assert.equal(regenRes.statusCode, 200);
    const codes = regenRes.json().recoveryCodes as string[];
    assert.equal(codes.length, 10);
    for (const c of codes) {
      assert.match(c, /^[A-Z0-9]{5}-[A-Z0-9]{5}$/, `Expected 10-char XXXXX-XXXXX format, got ${c}`);
    }
  });

  it('L4: returns generic 401 instead of 429 on locked account login to prevent account enumeration', async () => {
    const lockedEmail = `l4-locked-${suffix}@frame.local`;
    await db.insert(schema.users).values({
      email: lockedEmail,
      name: 'Locked User',
      role: 'user',
      passwordHash: await hashPassword(pass),
      isActive: true,
      failedLoginAttempts: 5,
      lockedUntil: new Date(Date.now() + 600_000)
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.52',
      payload: { email: lockedEmail, password: pass }
    });
    assert.equal(res.statusCode, 401);
  });
});
