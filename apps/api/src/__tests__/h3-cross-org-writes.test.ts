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

describe('H3: Cross-organisation and cross-assessment ownership checks', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let userCookie = '';
  let userCsrf = '';
  let auditorCookie = '';
  let auditorCsrf = '';
  let orgAId = '';
  let buA1Id = '';
  let orgBId = '';
  let buB1Id = '';
  let sysA1Id = '';
  let assessmentA1Id = '';
  let assessmentB1Id = '';
  let responseB1Id = '';
  let commentB1Id = '';
  let validQuestionId = '';
  let foreignQuestionId = '';

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const passHash = await hashPassword('StrongTestPass2026!@#');

    const [orgA] = await db
      .insert(schema.organisations)
      .values({ name: `H3 Org A ${suffix}`, slug: `h3-org-a-${suffix}` })
      .returning();
    orgAId = orgA.id;

    const [buA1] = await db
      .insert(schema.businessUnits)
      .values({ organisationId: orgAId, name: 'BU A1', code: `BUA1-${suffix}` })
      .returning();
    buA1Id = buA1.id;

    const [orgB] = await db
      .insert(schema.organisations)
      .values({ name: `H3 Org B ${suffix}`, slug: `h3-org-b-${suffix}` })
      .returning();
    orgBId = orgB.id;

    const [buB1] = await db
      .insert(schema.businessUnits)
      .values({ organisationId: orgBId, name: 'BU B1', code: `BUB1-${suffix}` })
      .returning();
    buB1Id = buB1.id;

    const createScopedUser = async (email: string, role: string) => {
      const [u] = await db
        .insert(schema.users)
        .values({ email, name: email, role, passwordHash: passHash, isActive: true })
        .returning();
      await db.insert(schema.userScopes).values({
        userId: u.id,
        organisationId: orgAId,
        businessUnitId: buA1Id
      });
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

    const scopedUser = await createScopedUser(`h3-user-${suffix}@frame.local`, 'user');
    userCookie = scopedUser.cookie;
    userCsrf = scopedUser.csrf;

    const scopedAuditor = await createScopedUser(`h3-auditor-${suffix}@frame.local`, 'auditor');
    auditorCookie = scopedAuditor.cookie;
    auditorCsrf = scopedAuditor.csrf;

    const [sysA1] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: orgAId,
        businessUnitId: buA1Id,
        ownerId: scopedUser.user.id,
        name: 'System A1',
        description: 'System A1 description'
      })
      .returning();
    sysA1Id = sysA1.id;

    const [sysB1] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: orgBId,
        businessUnitId: buB1Id,
        ownerId: scopedUser.user.id,
        name: 'System B1',
        description: 'System B1 description'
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
    validQuestionId = qRow.questions.id;

    // Create a second questionnaire version with a foreign question
    const [foreignQv] = await db
      .insert(schema.questionnaireVersions)
      .values({
        versionLabel: `foreign-${suffix}`,
        status: 'draft',
        maturityLevelsJson: [],
        scoringConfigJson: {}
      })
      .returning();
    const [foreignDim] = await db
      .insert(schema.dimensions)
      .values({
        questionnaireVersionId: foreignQv.id,
        code: 'X',
        name: 'Foreign',
        description: 'Foreign dim',
        orderIndex: 1,
        levelDescriptorsJson: {}
      })
      .returning();
    const [foreignQ] = await db
      .insert(schema.questions)
      .values({
        dimensionId: foreignDim.id,
        code: 'X1',
        text: 'Foreign question',
        guidance: 'Foreign guidance',
        orderIndex: 1
      })
      .returning();
    foreignQuestionId = foreignQ.id;

    const [assA1] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sysA1Id,
        questionnaireVersionId: publishedQ.id,
        title: 'Assessment A1',
        selectedDimensionsJson: [],
        assessorId: scopedUser.user.id,
        status: 'in_progress'
      })
      .returning();
    assessmentA1Id = assA1.id;

    const [assB1] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sysB1.id,
        questionnaireVersionId: publishedQ.id,
        title: 'Assessment B1',
        selectedDimensionsJson: [],
        assessorId: scopedUser.user.id,
        status: 'in_progress'
      })
      .returning();
    assessmentB1Id = assB1.id;

    const [respB1] = await db
      .insert(schema.responses)
      .values({
        assessmentId: assessmentB1Id,
        questionId: validQuestionId,
        rating: 2,
        rationale: 'B1 response',
        responderId: scopedUser.user.id
      })
      .returning();
    responseB1Id = respB1.id;

    const [commB1] = await db
      .insert(schema.comments)
      .values({
        assessmentId: assessmentB1Id,
        questionId: validQuestionId,
        authorId: scopedUser.user.id,
        body: 'B1 comment'
      })
      .returning();
    commentB1Id = commB1.id;
  });

  it('rejects creating or importing a system with a business unit from another organisation', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/ai-systems',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        organisationId: orgAId,
        businessUnitId: buB1Id,
        name: 'Cross-Org BU System'
      }
    });
    assert.ok(createRes.statusCode >= 400 && createRes.statusCode < 500, `Expected 4xx, got ${createRes.statusCode}`);

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/ai-systems/import',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        items: [{ organisationId: orgAId, businessUnitId: buB1Id, name: 'Imported Cross-Org BU' }]
      }
    });
    assert.ok(importRes.statusCode >= 400 && importRes.statusCode < 500, `Expected 4xx, got ${importRes.statusCode}`);
  });

  it('rejects moving an existing system to another organisation or out-of-scope business unit', async () => {
    const moveRes = await app.inject({
      method: 'PUT',
      url: `/api/ai-systems/${sysA1Id}`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        organisationId: orgBId,
        businessUnitId: buB1Id
      }
    });
    assert.equal(moveRes.statusCode, 403);
  });

  it('rejects actions and audit findings referencing an assessment from another system or foreign question', async () => {
    const actionRes = await app.inject({
      method: 'POST',
      url: '/api/actions',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        aiSystemId: sysA1Id,
        assessmentId: assessmentB1Id,
        title: 'Cross-system action'
      }
    });
    assert.equal(actionRes.statusCode, 400);

    const actionForeignQRes = await app.inject({
      method: 'POST',
      url: '/api/actions',
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        aiSystemId: sysA1Id,
        assessmentId: assessmentA1Id,
        questionId: foreignQuestionId,
        title: 'Foreign question action'
      }
    });
    assert.equal(actionForeignQRes.statusCode, 400);

    const findingRes = await app.inject({
      method: 'POST',
      url: '/api/audit-findings',
      headers: { cookie: auditorCookie, 'x-csrf-token': auditorCsrf },
      payload: {
        aiSystemId: sysA1Id,
        assessmentId: assessmentB1Id,
        title: 'Cross-system finding',
        observation: 'Should fail',
        severity: 'high'
      }
    });
    assert.equal(findingRes.statusCode, 400);
  });

  it('rejects responses, comments, and evidence referencing foreign questions, parents, or responses', async () => {
    const respRes = await app.inject({
      method: 'PUT',
      url: `/api/assessments/${assessmentA1Id}/responses`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        questionId: foreignQuestionId,
        rating: 3,
        rationale: 'Foreign question'
      }
    });
    assert.equal(respRes.statusCode, 400);

    const commentRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentA1Id}/comments`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        questionId: validQuestionId,
        parentId: commentB1Id,
        body: 'Cross-assessment parent comment'
      }
    });
    assert.equal(commentRes.statusCode, 400);

    const evidenceRes = await app.inject({
      method: 'POST',
      url: `/api/assessments/${assessmentA1Id}/evidence/link`,
      headers: { cookie: userCookie, 'x-csrf-token': userCsrf },
      payload: {
        responseId: responseB1Id,
        title: 'Cross-assessment evidence',
        url: 'https://example.com/evidence'
      }
    });
    assert.equal(evidenceRes.statusCode, 400);
  });
});
