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

describe('L5-L8: URL schemes, strict schemas, questionnaire draft scoping, notification ownership', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminCookie = '';
  let adminCsrf = '';
  let userCookie = '';
  let userCsrf = '';
  let orgId = '';
  let sysId = '';
  let assessmentId = '';
  let checklistId = '';
  let draftQId = '';
  let publishedQuestionId = '';
  let otherUserNotificationId = '';

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const pass = 'StrongTestPass2026!@#';
    const passHash = await hashPassword(pass);

    const [org] = await db
      .insert(schema.organisations)
      .values({ name: `L58 Org ${suffix}`, slug: `l58-org-${suffix}` })
      .returning();
    orgId = org.id;

    const loginUser = async (email: string, role: string) => {
      const [u] = await db
        .insert(schema.users)
        .values({ email, name: email, role, passwordHash: passHash, isActive: true })
        .returning();
      if (role !== 'admin') {
        await db.insert(schema.userScopes).values({ userId: u.id, organisationId: orgId });
      }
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
      const lc = extractCookie(loginRes.headers['set-cookie']);
      const lcsrf = loginRes.json().csrfToken as string;
      const totp = new OTPAuth.TOTP({
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(secret.base32)
      });
      const mfaRes = await app.inject({
        method: 'POST',
        url: '/api/auth/mfa/totp/verify',
        headers: { cookie: lc, 'x-csrf-token': lcsrf },
        payload: { code: totp.generate() }
      });
      return {
        user: u,
        cookie: extractCookie(mfaRes.headers['set-cookie']) || lc,
        csrf: (mfaRes.json().csrfToken as string) || lcsrf
      };
    };

    const admin = await loginUser(`l58-admin-${suffix}@frame.local`, 'admin');
    adminCookie = admin.cookie;
    adminCsrf = admin.csrf;

    const user = await loginUser(`l58-user-${suffix}@frame.local`, 'user');
    userCookie = user.cookie;
    userCsrf = user.csrf;

    const [sys] = await db
      .insert(schema.aiSystems)
      .values({ organisationId: orgId, ownerId: user.user.id, name: 'L58 Sys', description: 'Test' })
      .returning();
    sysId = sys.id;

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
    publishedQuestionId = qRow.questions.id;

    const [ass] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sysId,
        questionnaireVersionId: publishedQ.id,
        title: 'L58 Ass',
        selectedDimensionsJson: ['F'],
        assessorId: user.user.id,
        status: 'in_progress'
      })
      .returning();
    assessmentId = ass.id;

    const [cl] = await db
      .insert(schema.checklistRuns)
      .values({
        aiSystemId: sysId,
        title: 'L58 Checklist',
        section: 'pre_deployment',
        itemsJson: []
      })
      .returning();
    checklistId = cl.id;

    const [draftQv] = await db
      .insert(schema.questionnaireVersions)
      .values({
        versionLabel: `l58-draft-${suffix}`,
        status: 'draft',
        maturityLevelsJson: [],
        scoringConfigJson: {}
      })
      .returning();
    draftQId = draftQv.id;

    const [notif] = await db
      .insert(schema.notifications)
      .values({
        userId: admin.user.id,
        title: 'Admin Notification',
        body: 'Private',
        link: '/'
      })
      .returning();
    otherUserNotificationId = notif.id;
  });

  it('L5: rejects non-http/https URLs in system creation and evidence links', async () => {
    const sysRes = await app.inject({
      method: 'POST',
      url: '/api/ai-systems',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        organisationId: orgId,
        name: 'Bad URL Sys',
        description: 'Desc',
        lifecycleStage: 'pilot',
        deploymentType: 'assistant',
        aaefUrl: 'javascript:alert(1)'
      }
    });
    assert.equal(sysRes.statusCode, 400);

    const evRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/evidence/link`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        title: 'Bad Evidence URL',
        url: 'data:text/html,<script>alert(1)</script>'
      }
    });
    assert.equal(evRes.statusCode, 400);
  });

  it('L6: rejects arbitrary z.any() payloads on checklist and questionnaire scoring config', async () => {
    const clRes = await app.inject({
      method: 'PUT',
      url: `/api/checklists/${checklistId}`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        itemsJson: [{ arbitraryJunk: 123 }]
      }
    });
    assert.equal(clRes.statusCode, 400);

    const qRes = await app.inject({
      method: 'PUT',
      url: `/api/questionnaires/${draftQId}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: {
        scoringConfigJson: { unexpectedKey: 'bad' }
      }
    });
    assert.equal(qRes.statusCode, 400);
  });

  it('L7: prevents editing questions that do not belong to the target draft questionnaire', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/questionnaires/${draftQId}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: {
        questionUpdates: [{ id: publishedQuestionId, text: 'Mutated published question!' }]
      }
    });
    assert.equal(res.statusCode, 400);
  });

  it('L8: prevents marking another user notification as read', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/notifications/${otherUserNotificationId}/read`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf }
    });
    assert.equal(res.statusCode, 404);

    const [notifAfter] = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, otherUserNotificationId))
      .limit(1);
    assert.equal(notifAfter.readAt, null);
  });
});
