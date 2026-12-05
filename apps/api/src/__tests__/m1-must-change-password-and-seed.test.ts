import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as OTPAuth from 'otpauth';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../..');

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('M1: Enforce mustChangePassword and remove hardcoded demo password', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = '';
  let csrf = '';

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const pass = 'StrongTestPass2026!@#';
    const passHash = await hashPassword(pass);
    const email = `m1-mustchange-${suffix}@frame.local`;

    const [u] = await db
      .insert(schema.users)
      .values({
        email,
        name: 'M1 Must Change',
        role: 'user',
        passwordHash: passHash,
        isActive: true,
        mustChangePassword: true
      })
      .returning();

    const secret = new OTPAuth.Secret({ size: 20 });
    const { encryptedSecret, keyVersion } = encryptTotpSecret(secret.base32);
    await db.insert(schema.totpSecrets).values({
      userId: u.id,
      encryptedSecret,
      keyVersion,
      verified: true
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: pass }
    });
    const loginCookie = extractCookie(loginRes.headers['set-cookie']);
    const loginCsrf = loginRes.json().csrfToken as string;
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret.base32)
    });
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/mfa/totp/verify',
      headers: { cookie: loginCookie, 'x-csrf-token': loginCsrf },
      payload: { code: totp.generate() }
    });
    cookie = extractCookie(mfaRes.headers['set-cookie']) || loginCookie;
    csrf = (mfaRes.json().csrfToken as string) || loginCsrf;
  });

  it('blocks API endpoints with 403 when mustChangePassword is true, while allowing /auth/me and /auth/password/change', async () => {
    const systemsRes = await app.inject({
      method: 'GET',
      url: '/api/ai-systems',
      headers: { cookie }
    });
    assert.equal(systemsRes.statusCode, 403);

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie }
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().user.mustChangePassword, true);

    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: {
        currentPassword: 'StrongTestPass2026!@#',
        newPassword: 'UpdatedStrongPass2026!@#'
      }
    });
    assert.equal(changeRes.statusCode, 200);
    const nextCookie = extractCookie(changeRes.headers['set-cookie']) || cookie;

    const systemsAfter = await app.inject({
      method: 'GET',
      url: '/api/ai-systems',
      headers: { cookie: nextCookie }
    });
    assert.equal(systemsAfter.statusCode, 200);
  });

  it('does not contain hardcoded demo password in seed.ts and refuses demo seeding in production', () => {
    const seedSrc = fs.readFileSync(path.join(repoRoot, 'apps/api/src/db/seed.ts'), 'utf8');
    assert.equal(seedSrc.includes('DemoFrame2026!ChangeMe'), false);
    assert.equal(seedSrc.includes("nodeEnv === 'production'"), true);
  });
});
