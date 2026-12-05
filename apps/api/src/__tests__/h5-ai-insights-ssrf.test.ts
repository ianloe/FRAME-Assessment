import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';
import * as aiInsightsModule from '../routes/aiInsights.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('H5: AI Insights SSRF and data egress protections', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let userCookie = '';
  let userCsrf = '';
  let orgId = '';
  let sysId = '';

  before(async () => {
    await runMigrations();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const passHash = await hashPassword('StrongTestPass2026!@#');

    const [org] = await db
      .insert(schema.organisations)
      .values({ name: `H5 Org ${suffix}`, slug: `h5-org-${suffix}` })
      .returning();
    orgId = org.id;

    const email = `h5-user-${suffix}@frame.local`;
    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'H5 User', role: 'user', passwordHash: passHash, isActive: true })
      .returning();
    await db.insert(schema.userScopes).values({ userId: u.id, organisationId: orgId });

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
      payload: { email, password: 'StrongTestPass2026!@#' }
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
    userCookie = extractCookie(mfaRes.headers['set-cookie']) || loginCookie;
    userCsrf = (mfaRes.json().csrfToken as string) || loginCsrf;

    const [sys] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: orgId,
        ownerId: u.id,
        name: 'H5 System',
        description: 'H5 SSRF test system'
      })
      .returning();
    sysId = sys.id;
  });

  it('defaults allowUserOverride to false', () => {
    assert.equal(aiInsightsModule.DEFAULT_AI_INSIGHTS_CONFIG.allowUserOverride, false);
  });

  it('rejects private, loopback, link-local, and metadata IPv4/IPv6 addresses', () => {
    const isDisallowedIp = (
      aiInsightsModule as unknown as { isDisallowedIp?: (ip: string) => boolean }
    ).isDisallowedIp;
    assert.equal(typeof isDisallowedIp, 'function', 'isDisallowedIp must be exported');

    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456:789a::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254'
    ]) {
      assert.equal(isDisallowedIp!(ip), true, `Expected ${ip} to be disallowed`);
    }
    assert.equal(isDisallowedIp!('8.8.8.8'), false);
  });

  it('blocks user override and generate when global AI Insights is disabled', async () => {
    await db
      .insert(schema.settings)
      .values({
        key: 'ai_insights_config',
        valueJson: {
          ...aiInsightsModule.DEFAULT_AI_INSIGHTS_CONFIG,
          enabled: false,
          allowUserOverride: true
        }
      })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: {
          valueJson: {
            ...aiInsightsModule.DEFAULT_AI_INSIGHTS_CONFIG,
            enabled: false,
            allowUserOverride: true
          }
        }
      });

    // Even if a user previously saved a personal config, generate must be blocked when global enabled is false
    const saveRes = await app.inject({
      method: 'PUT',
      url: '/api/ai-insights/user-config',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        enabled: true,
        provider: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-12345678'
      }
    });
    assert.equal(saveRes.statusCode, 200);

    const genRes = await app.inject({
      method: 'POST',
      url: '/api/ai-insights/generate',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: { aiSystemIds: [sysId] }
    });
    assert.equal(genRes.statusCode, 403);
  });

  it('rejects unapproved custom/HTTP hosts in user-config', async () => {
    await db
      .insert(schema.settings)
      .values({
        key: 'ai_insights_config',
        valueJson: {
          ...aiInsightsModule.DEFAULT_AI_INSIGHTS_CONFIG,
          enabled: true,
          allowUserOverride: true
        }
      })
      .onConflictDoUpdate({
        target: schema.settings.key,
        set: {
          valueJson: {
            ...aiInsightsModule.DEFAULT_AI_INSIGHTS_CONFIG,
            enabled: true,
            allowUserOverride: true
          }
        }
      });

    const httpRes = await app.inject({
      method: 'PUT',
      url: '/api/ai-insights/user-config',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        enabled: true,
        provider: 'custom',
        model: 'test',
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: 'sk-test'
      }
    });
    assert.ok(httpRes.statusCode >= 400 && httpRes.statusCode < 500);

    const unapprovedRes = await app.inject({
      method: 'PUT',
      url: '/api/ai-insights/user-config',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        enabled: true,
        provider: 'custom',
        model: 'test',
        baseUrl: 'https://evil.attacker.example/v1',
        apiKey: 'sk-test'
      }
    });
    assert.ok(unapprovedRes.statusCode >= 400 && unapprovedRes.statusCode < 500);
  });
});
