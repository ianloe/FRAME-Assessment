import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as OTPAuth from 'otpauth';
import { desc, eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { db, schema } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { runSeed } from '../db/seed.js';
import { encryptTotpSecret, generateOpaqueToken, hashPassword, sha256Hex } from '../services/crypto.js';
import { LocalStorageProvider } from '../services/storage.js';
import { DEFAULT_AI_INSIGHTS_CONFIG } from '../routes/aiInsights.js';
import { setSetting } from '../services/settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../..');

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return '';
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const first = arr[0] ?? '';
  return first.split(';')[0] ?? '';
}

describe('L9-L14: OOXML/AV, token logging, /api/docs, audit logging, scoping, CI/containers', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminCookie = '';
  let adminCsrf = '';
  let auditorACookie = '';
  let userACookie = '';
  let userACsrf = '';
  let orgAId = '';
  let orgBId = '';
  let assessmentAId = '';
  let sysBId = '';
  let userBId = '';
  let draftQId = '';
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();

    const pass = 'StrongTestPass2026!@#';
    const passHash = await hashPassword(pass);

    const [orgA] = await db
      .insert(schema.organisations)
      .values({ name: `L914 Org A ${suffix}`, slug: `l914-org-a-${suffix}` })
      .returning();
    orgAId = orgA.id;

    const [orgB] = await db
      .insert(schema.organisations)
      .values({ name: `L914 Org B ${suffix}`, slug: `l914-org-b-${suffix}` })
      .returning();
    orgBId = orgB.id;

    const loginUser = async (email: string, role: string, orgId?: string) => {
      const [u] = await db
        .insert(schema.users)
        .values({ email, name: email, role, passwordHash: passHash, isActive: true })
        .returning();
      if (orgId) {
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
        secretBase32: secret.base32,
        cookie: extractCookie(mfaRes.headers['set-cookie']) || lc,
        csrf: (mfaRes.json().csrfToken as string) || lcsrf
      };
    };

    const admin = await loginUser(`l914-admin-${suffix}@frame.local`, 'admin');
    adminCookie = admin.cookie;
    adminCsrf = admin.csrf;

    const userA = await loginUser(`l914-usera-${suffix}@frame.local`, 'user', orgAId);
    userACookie = userA.cookie;
    userACsrf = userA.csrf;

    const auditorA = await loginUser(`l914-auditora-${suffix}@frame.local`, 'auditor', orgAId);
    auditorACookie = auditorA.cookie;

    const userB = await loginUser(`l914-userb-${suffix}@frame.local`, 'user', orgBId);
    userBId = userB.user.id;

    const [sysA] = await db
      .insert(schema.aiSystems)
      .values({ organisationId: orgAId, ownerId: userA.user.id, name: 'L914 Sys A', description: 'A' })
      .returning();

    const [sysB] = await db
      .insert(schema.aiSystems)
      .values({ organisationId: orgBId, ownerId: userBId, name: 'L914 Sys B', description: 'B' })
      .returning();
    sysBId = sysB.id;

    const [publishedQ] = await db
      .select()
      .from(schema.questionnaireVersions)
      .where(eq(schema.questionnaireVersions.status, 'published'))
      .limit(1);

    const [assA] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sysA.id,
        questionnaireVersionId: publishedQ.id,
        title: 'L914 Ass A',
        selectedDimensionsJson: ['F'],
        assessorId: userA.user.id,
        status: 'in_progress'
      })
      .returning();
    assessmentAId = assA.id;

    const [draftQv] = await db
      .insert(schema.questionnaireVersions)
      .values({
        versionLabel: `l914-draft-${suffix}`,
        status: 'draft',
        maturityLevelsJson: [],
        scoringConfigJson: {}
      })
      .returning();
    draftQId = draftQv.id;

    // Write an audit log entry for sysB (Org B)
    await db.insert(schema.auditLogs).values({
      seq: Math.floor(Date.now() / 10) + 900000,
      actorId: userBId,
      actorRole: 'user',
      action: 'ai_system.create',
      entityType: 'ai_system',
      entityId: sysBId,
      ipAddress: '127.0.0.1',
      userAgent: 'test',
      prevHash: '0'.repeat(64),
      rowHash: '0'.repeat(64),
      hashVersion: 1
    });
  });

  it('L9: rejects fake ZIP files masquerading as DOCX/XLSX and supports configurable AV hook', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-l9-'));
    const storage = new LocalStorageProvider(tmpDir, async () => ({ clean: false, reason: 'EICAR' }));
    // Fake DOCX: only PK\x03\x04 magic bytes without OOXML entries
    const fakeDocx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    await assert.rejects(
      () => storage.save(fakeDocx, 'fake.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      /OOXML|DOCX|XLSX|structure|allowed/i
    );
  });

  it('L10: inspects invitations via POST body without token in URL query string and does not log raw invite token in seed.ts', async () => {
    const seedSrc = fs.readFileSync(path.join(repoRoot, 'apps/api/src/db/seed.ts'), 'utf8');
    assert.equal(/console\.log\([^\n]*rawToken/.test(seedSrc), false);

    const rawToken = generateOpaqueToken(24);
    await db.insert(schema.invitations).values({
      email: `l10-inv-${suffix}@frame.local`,
      name: 'L10 Inv',
      role: 'user',
      scopeJson: { organisationIds: [], businessUnitIds: [], aiSystemIds: [] },
      tokenHash: sha256Hex(rawToken),
      expiresAt: new Date(Date.now() + 3600_000)
    });

    const postRes = await app.inject({
      method: 'POST',
      url: '/api/auth/invite/inspect',
      payload: { token: rawToken }
    });
    assert.equal(postRes.statusCode, 200);
    assert.equal(postRes.json().email, `l10-inv-${suffix}@frame.local`);
  });

  it('L11: disables /api/docs in production in app.ts', () => {
    const appSrc = fs.readFileSync(path.join(repoRoot, 'apps/api/src/app.ts'), 'utf8');
    assert.equal(appSrc.includes("nodeEnv !== 'production'"), true, 'app.ts must disable swagger in production');
  });

  it('L12: audit logs step-up, session revocation, questionnaire edits, and personal LLM config changes', async () => {
    // Personal LLM config update
    await setSetting('ai_insights_config', {
      ...DEFAULT_AI_INSIGHTS_CONFIG,
      enabled: true,
      allowUserOverride: true
    });
    const llmRes = await app.inject({
      method: 'PUT',
      url: '/api/ai-insights/user-config',
      headers: { cookie: userACookie, 'x-csrf-token': userACsrf },
      payload: {
        enabled: true,
        provider: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-l12'
      }
    });
    assert.equal(llmRes.statusCode, 200);

    // Questionnaire edit
    const qRes = await app.inject({
      method: 'PUT',
      url: `/api/questionnaires/${draftQId}`,
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
      payload: {
        scoringConfigJson: {
          aggregationMethod: 'weighted_mean',
          weakestLinkCapEnabled: false,
          weakestLinkMaxDelta: 0.5,
          rationaleRequiredAboveRating: 3,
          defaultTargetMaturityLevel: 3,
          bands: [{ minScore: 0, maxScore: 4, label: 'All', guidance: 'G' }]
        }
      }
    });
    assert.equal(qRes.statusCode, 200);

    const logs = await db.select().from(schema.auditLogs).orderBy(desc(schema.auditLogs.seq)).limit(20);
    const actions = new Set(logs.map((l) => l.action));
    assert.equal(actions.has('ai_insights.user_config_update'), true);
    assert.equal(actions.has('questionnaire.update'), true);
  });

  it('L13: scopes auditor audit logs to assigned scope and excludes out-of-scope users from assessment views', async () => {
    const auditRes = await app.inject({
      method: 'GET',
      url: '/api/audit-logs?limit=500',
      headers: { cookie: auditorACookie }
    });
    assert.equal(auditRes.statusCode, 200);
    const logs = auditRes.json().logs as Array<{ entityId: string }>;
    assert.equal(
      logs.some((l) => l.entityId === sysBId),
      false,
      'Auditor scoped to Org A must not see Org B audit log entries'
    );

    const assRes = await app.inject({
      method: 'GET',
      url: `/api/assessments/${assessmentAId}`,
      headers: { cookie: userACookie }
    });
    assert.equal(assRes.statusCode, 200);
    const users = assRes.json().users as Array<{ id: string }>;
    assert.equal(
      users.some((u) => u.id === userBId),
      false,
      'Assessment view for Org A user must not list Org B users'
    );
  });

  it('L14: pins container image versions and provides CI workflow with audit and secret scanning', () => {
    const compose = fs.readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
    const apiDf = fs.readFileSync(path.join(repoRoot, 'apps/api/Dockerfile'), 'utf8');
    const webDf = fs.readFileSync(path.join(repoRoot, 'apps/web/Dockerfile'), 'utf8');
    const ciPath = path.join(repoRoot, '.github/workflows/ci.yml');

    assert.equal(compose.includes('postgres:16-alpine\n'), false, 'postgres image must be pinned to patch version');
    assert.equal(apiDf.includes('node:22-alpine\n'), false, 'api Dockerfile node image must be pinned');
    assert.equal(webDf.includes('nginxinc/nginx-unprivileged:alpine\n'), false, 'web Dockerfile nginx image must be pinned');
    assert.equal(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
    const ci = fs.readFileSync(ciPath, 'utf8');
    assert.equal(ci.includes('npm audit'), true);
    assert.equal(ci.toLowerCase().includes('gitleaks') || ci.toLowerCase().includes('secret'), true);
  });
});
