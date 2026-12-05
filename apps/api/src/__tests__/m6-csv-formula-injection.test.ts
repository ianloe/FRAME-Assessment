import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { runSeed } from '../db/seed.js';
import { encryptTotpSecret, hashPassword } from '../services/crypto.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('M6: CSV formula injection protection across all exports', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = '';
  let assessmentId = '';

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const pass = 'StrongTestPass2026!@#';
    const email = `m6-user-${suffix}@frame.local`;

    const [org] = await db
      .insert(schema.organisations)
      .values({ name: `M6 Org ${suffix}`, slug: `m6-org-${suffix}` })
      .returning();

    const [u] = await db
      .insert(schema.users)
      .values({ email, name: 'M6 User', role: 'user', passwordHash: await hashPassword(pass), isActive: true })
      .returning();
    await db.insert(schema.userScopes).values({ userId: u.id, organisationId: org.id });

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

    const [sys] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: org.id,
        ownerId: u.id,
        name: '=CMD("calc")',
        description: '+1+1'
      })
      .returning();

    const [publishedQ] = await db
      .select()
      .from(schema.questionnaireVersions)
      .where(eq(schema.questionnaireVersions.status, 'published'))
      .limit(1);

    const [qRow] = await db
      .select()
      .from(schema.questions)
      .innerJoin(schema.dimensions, eq(schema.questions.dimensionId, schema.dimensions.id))
      .where(eq(schema.dimensions.questionnaireVersionId, publishedQ.id))
      .limit(1);

    const [ass] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sys.id,
        questionnaireVersionId: publishedQ.id,
        title: '@SUM(1+1)',
        selectedDimensionsJson: [qRow.dimensions.code],
        assessorId: u.id,
        status: 'in_progress'
      })
      .returning();
    assessmentId = ass.id;

    await db.insert(schema.responses).values({
      assessmentId,
      questionId: qRow.questions.id,
      rating: 2,
      rationale: '=HYPERLINK("http://evil.example","click")',
      responderId: u.id
    });
  });

  it('neutralises formula payloads in systems, assessment, and portfolio CSV exports', async () => {
    const sysCsvRes = await app.inject({
      method: 'GET',
      url: '/api/ai-systems/export/csv',
      headers: { cookie }
    });
    assert.equal(sysCsvRes.statusCode, 200);
    assert.equal(sysCsvRes.body.includes("'=CMD"), true, 'Systems CSV must escape =CMD');
    assert.equal(sysCsvRes.body.includes("'+1+1"), true, 'Systems CSV must escape +1+1');

    const assCsvRes = await app.inject({
      method: 'GET',
      url: `/api/reports/assessments/${assessmentId}/csv`,
      headers: { cookie }
    });
    assert.equal(assCsvRes.statusCode, 200);
    assert.equal(
      assCsvRes.body.includes("'=HYPERLINK"),
      true,
      `Assessment CSV must escape =HYPERLINK, got: ${assCsvRes.body.slice(0, 500)}`
    );

    const portCsvRes = await app.inject({
      method: 'GET',
      url: '/api/reports/portfolio/csv',
      headers: { cookie }
    });
    assert.equal(portCsvRes.statusCode, 200);
    assert.equal(portCsvRes.body.includes("'=CMD"), true, 'Portfolio CSV must escape =CMD');
    assert.equal(portCsvRes.body.includes("'@SUM"), true, 'Portfolio CSV must escape @SUM');
  });
});
