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

describe('H4: Four-eyes review enforcement, status locking, and revision binding', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let userCookie = '';
  let userCsrf = '';
  let adminCookie = '';
  let adminCsrf = '';
  let reviewerCookie = '';
  let reviewerCsrf = '';
  let assessmentId = '';
  let questionId = '';

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const passHash = await hashPassword('StrongTestPass2026!@#');

    const [org] = await db
      .insert(schema.organisations)
      .values({ name: `H4 Org ${suffix}`, slug: `h4-org-${suffix}` })
      .returning();

    const loginUser = async (email: string, role: string, isReviewer: boolean) => {
      const [u] = await db
        .insert(schema.users)
        .values({ email, name: email, role, isReviewer, passwordHash: passHash, isActive: true })
        .returning();
      if (role !== 'admin') {
        await db.insert(schema.userScopes).values({ userId: u.id, organisationId: org.id });
      }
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
      return {
        user: u,
        cookie: extractCookie(mfaRes.headers['set-cookie']) || loginCookie,
        csrf: (mfaRes.json().csrfToken as string) || loginCsrf
      };
    };

    const userSession = await loginUser(`h4-user-${suffix}@frame.local`, 'user', false);
    userCookie = userSession.cookie;
    userCsrf = userSession.csrf;

    const adminSession = await loginUser(`h4-admin-${suffix}@frame.local`, 'admin', true);
    adminCookie = adminSession.cookie;
    adminCsrf = adminSession.csrf;

    const reviewerSession = await loginUser(`h4-rev-${suffix}@frame.local`, 'user', true);
    reviewerCookie = reviewerSession.cookie;
    reviewerCsrf = reviewerSession.csrf;

    const [sys] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: org.id,
        ownerId: userSession.user.id,
        name: 'H4 System',
        description: 'Four-eyes test system'
      })
      .returning();

    const [publishedQ] = await db
      .select()
      .from(schema.questionnaireVersions)
      .where(eq(schema.questionnaireVersions.status, 'published'))
      .limit(1);

    const qRows = await db
      .select()
      .from(schema.questions)
      .innerJoin(schema.dimensions, eq(schema.questions.dimensionId, schema.dimensions.id))
      .where(eq(schema.dimensions.questionnaireVersionId, publishedQ.id));
    questionId = qRows[0].questions.id;

    const [ass] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sys.id,
        questionnaireVersionId: publishedQ.id,
        title: 'H4 Assessment',
        selectedDimensionsJson: ['F', 'R', 'A', 'M', 'E'],
        assessorId: userSession.user.id,
        status: 'in_progress'
      })
      .returning();
    assessmentId = ass.id;

    // Admin answers one question on the user's assessment (so admin is a contributor/answerer!)
    const ansRes = await app.inject({
      method: 'PUT',
      url: `/api/assessments/${assessmentId}/responses`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: {
        questionId,
        rating: 3,
        rationale: 'Admin contributed an answer'
      }
    });
    assert.equal(ansRes.statusCode, 200);

    // Fill remaining questions as user so submit succeeds
    for (const q of qRows.slice(1)) {
      await db.insert(schema.responses).values({
        assessmentId,
        questionId: q.questions.id,
        rating: 3,
        rationale: 'Answered',
        responderId: userSession.user.id
      });
    }

    const submitRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/submit`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {}
    });
    assert.equal(submitRes.statusCode, 200);
  });

  it('bars an administrator who answered a question from reviewing the assessment', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/review`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: { decision: 'approved', reason: 'Self-approving contributed assessment' }
    });
    assert.equal(res.statusCode, 403);
  });

  it('locks answers and evidence while submitted or in_review, and reopens on changes_requested', async () => {
    const respWhileSubmitted = await app.inject({
      method: 'PUT',
      url: `/api/assessments/${assessmentId}/responses`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: { questionId, rating: 4, rationale: 'Mutate while submitted' }
    });
    assert.equal(respWhileSubmitted.statusCode, 400);

    const evWhileSubmitted = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/evidence/link`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: { title: 'Mutate evidence', url: 'https://example.com/ev' }
    });
    assert.equal(evWhileSubmitted.statusCode, 400);

    // Reviewer moves to in_review: still locked
    const inRevRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/review`,
      headers: { cookie: reviewerCookie, 'x-csrf-token': reviewerCsrf },
      payload: { decision: 'in_review', reason: 'Reviewing' }
    });
    assert.equal(inRevRes.statusCode, 200);

    const respWhileInReview = await app.inject({
      method: 'PUT',
      url: `/api/assessments/${assessmentId}/responses`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: { questionId, rating: 4, rationale: 'Mutate while in_review' }
    });
    assert.equal(respWhileInReview.statusCode, 400);

    // Reviewer requests changes: reopened
    const changesRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/review`,
      headers: { cookie: reviewerCookie, 'x-csrf-token': reviewerCsrf },
      payload: { decision: 'changes_requested', reason: 'Please clarify' }
    });
    assert.equal(changesRes.statusCode, 200);

    const respAfterReopen = await app.inject({
      method: 'PUT',
      url: `/api/assessments/${assessmentId}/responses`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: { questionId, rating: 4, rationale: 'Updated after changes requested' }
    });
    assert.equal(respAfterReopen.statusCode, 200);
  });

  it('rejects review approval with a stale expectedRevision and accepts the current revision', async () => {
    const submitRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/submit`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {}
    });
    assert.equal(submitRes.statusCode, 200);
    const currentRevision = submitRes.json().reviewRevision as number;
    assert.ok(typeof currentRevision === 'number' && currentRevision >= 1);

    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/review`,
      headers: { cookie: reviewerCookie, 'x-csrf-token': reviewerCsrf },
      payload: {
        decision: 'approved',
        reason: 'Stale approval',
        expectedRevision: currentRevision - 1
      }
    });
    assert.equal(staleRes.statusCode, 409);

    const freshRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentId}/review`,
      headers: { cookie: reviewerCookie, 'x-csrf-token': reviewerCsrf },
      payload: {
        decision: 'approved',
        reason: 'Verified exact revision',
        expectedRevision: currentRevision
      }
    });
    assert.equal(freshRes.statusCode, 200);
  });
});
