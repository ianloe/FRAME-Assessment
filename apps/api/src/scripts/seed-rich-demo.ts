import { and, eq } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SCORING_CONFIG,
  FRAME_CHECKLIST_TEMPLATES,
  calculateAssessmentScore
} from '@frame/shared';
import { db, pool, schema } from '../db/index.js';

interface DemoSystemSpec {
  orgSlug: string;
  buCode: string;
  name: string;
  description: string;
  lifecycleStage: 'idea' | 'pilot' | 'production' | 'retired';
  deploymentType:
    | 'assistant'
    | 'copilot'
    | 'autonomous_agent'
    | 'multi_agent'
    | 'predictive_model'
    | 'other';
  vendorOrInhouse: 'in_house' | 'vendor' | 'hybrid';
  modelAndPlatform: string;
  dataClassification: string;
  regulatoryTags: string[];
  riskTier: 'low' | 'medium' | 'high' | 'critical';
  targetMaturityLevel: number;
  aaefReference?: string;
  aaefUrl?: string;
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

const DOMAIN_RATIONALES: Record<string, string> = {
  FOCUS:
    'Business value hypothesis, stakeholder boundaries, and acceptable use scope documented in the system charter.',
  ROLES:
    'Named business owner, technical owner, and escalation duty roster confirmed in governance register.',
  AUTHORITY:
    'Technical guardrails, human-in-the-loop approval thresholds, and tool-call permissions verified in staging/production.',
  METRICS:
    'Leading operational indicators and lagging business outcome KPIs tracked on the weekly governance dashboard.',
  EVALUATION:
    'Red-team adversarial suite, drift monitoring, and periodic audit review cadence executed on schedule.'
};

export async function runRichDemoSeed() {
  const [qv] = await db
    .select()
    .from(schema.questionnaireVersions)
    .where(eq(schema.questionnaireVersions.versionLabel, 'FRAME v1.0'))
    .limit(1);

  if (!qv) {
    throw new Error('FRAME v1.0 questionnaire version not found. Run base seed first.');
  }

  const [meridianOrg] = await db
    .select()
    .from(schema.organisations)
    .where(eq(schema.organisations.slug, 'meridian-demo'))
    .limit(1);

  if (!meridianOrg) {
    throw new Error('meridian-demo organisation not found. Ensure base demo org exists first.');
  }

  const [demoUser] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, 'user@frame.local'))
    .limit(1);
  const [demoReviewer] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, 'reviewer@frame.local'))
    .limit(1);
  const [demoAuditor] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, 'auditor@frame.local'))
    .limit(1);
  const [adminUser] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.role, 'admin'))
    .limit(1);

  if (!demoUser || !demoReviewer || !demoAuditor) {
    throw new Error('Demo users (user@frame.local, reviewer@frame.local, auditor@frame.local) not found.');
  }

  // 1. Ensure second demo organisation exists
  let [harbourOrg] = await db
    .select()
    .from(schema.organisations)
    .where(eq(schema.organisations.slug, 'harbour-health-demo'))
    .limit(1);

  if (!harbourOrg) {
    [harbourOrg] = await db
      .insert(schema.organisations)
      .values({
        name: 'Harbour Health & Insurance (Demo)',
        slug: 'harbour-health-demo',
        description:
          'Demo healthcare and insurance group showcasing clinical triage, claims, and member-service AI governance.'
      })
      .returning();
  }

  // Grant demo users scope on harbour-health-demo if not already present
  for (const u of [demoUser, demoReviewer, demoAuditor]) {
    const existingScope = await db
      .select()
      .from(schema.userScopes)
      .where(
        and(
          eq(schema.userScopes.userId, u.id),
          eq(schema.userScopes.organisationId, harbourOrg.id)
        )
      )
      .limit(1);
    if (existingScope.length === 0) {
      await db.insert(schema.userScopes).values({
        userId: u.id,
        organisationId: harbourOrg.id
      });
    }
  }

  // 2. Ensure business units exist for both demo organisations
  const buSpecs = [
    { orgId: meridianOrg.id, name: 'Retail Banking', code: 'RB-01' },
    { orgId: meridianOrg.id, name: 'Operations & Risk', code: 'OR-02' },
    { orgId: meridianOrg.id, name: 'Wealth & Advisory', code: 'WA-03' },
    { orgId: meridianOrg.id, name: 'Fraud & Financial Crime', code: 'FC-04' },
    { orgId: harbourOrg.id, name: 'Clinical Operations', code: 'CO-01' },
    { orgId: harbourOrg.id, name: 'Underwriting & Claims', code: 'UC-02' },
    { orgId: harbourOrg.id, name: 'Member Services', code: 'MS-03' }
  ];

  const buMap = new Map<string, string>();
  for (const bu of buSpecs) {
    const [existing] = await db
      .select()
      .from(schema.businessUnits)
      .where(
        and(
          eq(schema.businessUnits.organisationId, bu.orgId),
          eq(schema.businessUnits.code, bu.code)
        )
      )
      .limit(1);
    if (existing) {
      buMap.set(`${bu.orgId}:${bu.code}`, existing.id);
    } else {
      const [inserted] = await db
        .insert(schema.businessUnits)
        .values({
          organisationId: bu.orgId,
          name: bu.name,
          code: bu.code
        })
        .returning();
      buMap.set(`${bu.orgId}:${bu.code}`, inserted.id);
    }
  }

  // 3. Ensure realistic AI systems exist
  const orgBySlug: Record<string, string> = {
    'meridian-demo': meridianOrg.id,
    'harbour-health-demo': harbourOrg.id
  };

  const systemSpecs: DemoSystemSpec[] = [
    {
      orgSlug: 'meridian-demo',
      buCode: 'FC-04',
      name: 'AML Transaction Monitoring Scorer (Demo)',
      description:
        'Machine-learning anomaly scorer prioritising suspicious cross-border wire transfers for compliance analyst review.',
      lifecycleStage: 'production',
      deploymentType: 'predictive_model',
      vendorOrInhouse: 'in_house',
      modelAndPlatform: 'Gradient Boosted Ensemble on Internal Feature Store',
      dataClassification: 'Restricted',
      regulatoryTags: ['MAS FEAT', 'AML/CFT', 'ISO 42001'],
      riskTier: 'critical',
      targetMaturityLevel: 4.0,
      aaefReference: 'AAEF-FC-004 (Profile: High-Risk Decision Support)',
      aaefUrl: 'https://github.com/ianloe/AAEF'
    },
    {
      orgSlug: 'meridian-demo',
      buCode: 'WA-03',
      name: 'Wealth Portfolio Rebalancing Advisor (Demo)',
      description:
        'Relationship-manager copilot generating suitability-checked rebalancing proposals and client briefing notes.',
      lifecycleStage: 'production',
      deploymentType: 'copilot',
      vendorOrInhouse: 'hybrid',
      modelAndPlatform: 'Enterprise LLM Gateway + Deterministic Suitability Engine',
      dataClassification: 'Confidential',
      regulatoryTags: ['MAS FEAT', 'PDPA'],
      riskTier: 'high',
      targetMaturityLevel: 3.5,
      aaefReference: 'AAEF-WA-002 (Profile: Assisted Advisor)',
      aaefUrl: 'https://github.com/ianloe/AAEF'
    },
    {
      orgSlug: 'meridian-demo',
      buCode: 'RB-01',
      name: 'Mortgage Credit Pre-Assessment Engine (Demo)',
      description:
        'Automated document extraction and income-verification assistant supporting retail mortgage underwriters.',
      lifecycleStage: 'pilot',
      deploymentType: 'multi_agent',
      vendorOrInhouse: 'hybrid',
      modelAndPlatform: 'Document OCR Pipeline + Rule-Bounded Verification Agents',
      dataClassification: 'Restricted',
      regulatoryTags: ['MAS FEAT', 'PDPA'],
      riskTier: 'high',
      targetMaturityLevel: 3.5
    },
    {
      orgSlug: 'meridian-demo',
      buCode: 'FC-04',
      name: 'Legacy Voice Biometric Fraud Screener (Demo)',
      description:
        'Decommissioned call-centre voiceprint classifier replaced by multi-factor behavioural telemetry.',
      lifecycleStage: 'retired',
      deploymentType: 'predictive_model',
      vendorOrInhouse: 'vendor',
      modelAndPlatform: 'Vendor Cloud Voiceprint API v2',
      dataClassification: 'Restricted',
      regulatoryTags: ['PDPA'],
      riskTier: 'high',
      targetMaturityLevel: 3.0
    },
    {
      orgSlug: 'harbour-health-demo',
      buCode: 'CO-01',
      name: 'Radiology Triage Prioritisation Engine (Demo)',
      description:
        'Computer-vision triage model flagging urgent chest X-ray findings for expedited radiologist sign-off.',
      lifecycleStage: 'production',
      deploymentType: 'predictive_model',
      vendorOrInhouse: 'vendor',
      modelAndPlatform: 'Medical Imaging Inference Appliance (On-Premise)',
      dataClassification: 'Restricted',
      regulatoryTags: ['HSA SaMD', 'PDPA', 'ISO 42001'],
      riskTier: 'critical',
      targetMaturityLevel: 4.0,
      aaefReference: 'AAEF-HC-001 (Profile: Clinical Triage)',
      aaefUrl: 'https://github.com/ianloe/AAEF'
    },
    {
      orgSlug: 'harbour-health-demo',
      buCode: 'UC-02',
      name: 'Medical Claims Adjudication Copilot (Demo)',
      description:
        'Copilot cross-checking policy exclusions, ICD-10 codes, and supporting discharge documentation for claims assessors.',
      lifecycleStage: 'pilot',
      deploymentType: 'copilot',
      vendorOrInhouse: 'hybrid',
      modelAndPlatform: 'Private Cloud LLM + Claims Policy Knowledge Graph',
      dataClassification: 'Confidential',
      regulatoryTags: ['PDPA', 'MAS FEAT'],
      riskTier: 'high',
      targetMaturityLevel: 3.5
    },
    {
      orgSlug: 'harbour-health-demo',
      buCode: 'CO-01',
      name: 'Discharge Summary Drafting Assistant (Demo)',
      description:
        'Clinician-reviewed assistant drafting structured patient discharge instructions from inpatient encounter notes.',
      lifecycleStage: 'pilot',
      deploymentType: 'assistant',
      vendorOrInhouse: 'in_house',
      modelAndPlatform: 'Hospital VPC Hosted LLM',
      dataClassification: 'Restricted',
      regulatoryTags: ['PDPA'],
      riskTier: 'medium',
      targetMaturityLevel: 3.0
    },
    {
      orgSlug: 'harbour-health-demo',
      buCode: 'MS-03',
      name: 'Member Benefits Eligibility Chatbot (Demo)',
      description:
        'Public-facing virtual assistant answering policy coverage, panel clinic, and claim status enquiries.',
      lifecycleStage: 'production',
      deploymentType: 'assistant',
      vendorOrInhouse: 'vendor',
      modelAndPlatform: 'Managed Conversational AI Platform',
      dataClassification: 'Internal',
      regulatoryTags: ['PDPA'],
      riskTier: 'low',
      targetMaturityLevel: 2.5
    }
  ];

  const systemByName = new Map<string, { id: string; targetMaturityLevel: number; orgId: string }>();
  const existingSystems = await db.select().from(schema.aiSystems);
  for (const s of existingSystems) {
    systemByName.set(s.name, {
      id: s.id,
      targetMaturityLevel: s.targetMaturityLevel,
      orgId: s.organisationId
    });
  }

  for (const spec of systemSpecs) {
    if (systemByName.has(spec.name)) continue;
    const orgId = orgBySlug[spec.orgSlug];
    const buId = buMap.get(`${orgId}:${spec.buCode}`);
    if (!orgId || !buId) continue;

    const [created] = await db
      .insert(schema.aiSystems)
      .values({
        organisationId: orgId,
        businessUnitId: buId,
        ownerId: demoUser.id,
        name: spec.name,
        description: spec.description,
        lifecycleStage: spec.lifecycleStage,
        deploymentType: spec.deploymentType,
        vendorOrInhouse: spec.vendorOrInhouse,
        modelAndPlatform: spec.modelAndPlatform,
        dataClassification: spec.dataClassification,
        regulatoryTags: spec.regulatoryTags,
        riskTier: spec.riskTier,
        targetMaturityLevel: spec.targetMaturityLevel,
        aaefReference: spec.aaefReference ?? '',
        aaefUrl: spec.aaefUrl ?? '',
        isDemo: true
      })
      .returning();

    systemByName.set(created.name, {
      id: created.id,
      targetMaturityLevel: created.targetMaturityLevel,
      orgId
    });
  }

  // 4. Load FRAME v1.0 questions
  const dims = await db
    .select()
    .from(schema.dimensions)
    .where(eq(schema.dimensions.questionnaireVersionId, qv.id));
  const allQuestions: Array<{
    id: string;
    code: string;
    dimensionCode: string;
    dimensionName: string;
    weight: number;
  }> = [];

  for (const d of dims) {
    const qs = await db
      .select()
      .from(schema.questions)
      .where(eq(schema.questions.dimensionId, d.id));
    for (const q of qs) {
      allQuestions.push({
        id: q.id,
        code: q.code,
        dimensionCode: d.code,
        dimensionName: d.name,
        weight: q.weight
      });
    }
  }

  const questionByCode = new Map(allQuestions.map((q) => [q.code, q]));

  async function ensureAssessment(params: {
    systemName: string;
    title: string;
    assessmentType: 'pre_deployment' | 'periodic_review' | 'incident_triggered' | 'post_change';
    status: 'draft' | 'in_progress' | 'submitted' | 'in_review' | 'changes_requested' | 'approved';
    daysAgoDate: number;
    nextReviewDays: number;
    narrativeSummary: string;
    dimensionBias: Record<string, number>;
    answeredCount?: number;
    naCodes?: string[];
    reviewDecision?: { decision: 'approved' | 'changes_requested' | 'submitted'; reason: string };
  }) {
    const sys = systemByName.get(params.systemName);
    if (!sys) return null;

    const [existing] = await db
      .select()
      .from(schema.assessments)
      .where(
        and(
          eq(schema.assessments.aiSystemId, sys.id),
          eq(schema.assessments.title, params.title)
        )
      )
      .limit(1);
    if (existing) return existing;

    const assessedAt = daysAgo(params.daysAgoDate);
    const isApproved = params.status === 'approved';
    const isReviewed =
      isApproved || params.status === 'in_review' || params.status === 'changes_requested';

    const [assessment] = await db
      .insert(schema.assessments)
      .values({
        aiSystemId: sys.id,
        questionnaireVersionId: qv.id,
        title: params.title,
        scopeType: 'full',
        selectedDimensionsJson: ['FOCUS', 'ROLES', 'AUTHORITY', 'METRICS', 'EVALUATION'],
        assessmentType: params.assessmentType,
        status: params.status,
        assessorId: demoUser.id,
        reviewerId: isReviewed ? demoReviewer.id : null,
        assessmentDate: assessedAt,
        nextReviewDue: daysFromNow(params.nextReviewDays),
        narrativeSummary: params.narrativeSummary,
        approvedAt: isApproved ? daysAgo(Math.max(1, params.daysAgoDate - 2)) : null,
        reviewRevision: params.status === 'in_review' || params.status === 'submitted' ? 2 : 1,
        isDemo: true,
        createdAt: assessedAt,
        updatedAt: assessedAt
      })
      .returning();

    const targetQuestions =
      params.answeredCount !== undefined
        ? allQuestions.slice(0, params.answeredCount)
        : allQuestions;
    const naSet = new Set(params.naCodes ?? []);

    const respRows = targetQuestions.map((q, idx) => {
      const isNa = naSet.has(q.code);
      const base = params.dimensionBias[q.dimensionCode] ?? 3;
      const offset = idx % 4 === 0 ? 1 : idx % 5 === 0 ? -1 : 0;
      const rating = isNa ? null : Math.max(1, Math.min(4, base + offset));
      return {
        assessmentId: assessment.id,
        questionId: q.id,
        rating,
        rationale: isNa
          ? `Control ${q.code} is not applicable to this deployment pattern.`
          : `${DOMAIN_RATIONALES[q.dimensionCode] ?? 'Evidence reviewed.'} (${q.code})`,
        confidence: (rating && rating >= 3 ? 'high' : 'medium') as 'high' | 'medium',
        isNa,
        naJustification: isNa ? 'Deployment architecture does not invoke this capability.' : '',
        responderId: demoUser.id
      };
    });

    if (respRows.length > 0) {
      await db.insert(schema.responses).values(respRows);
    }

    const score = calculateAssessmentScore(
      allQuestions,
      respRows.map((r) => ({ questionId: r.questionId, rating: r.rating, isNa: r.isNa })),
      DEFAULT_SCORING_CONFIG,
      sys.targetMaturityLevel
    );

    await db
      .update(schema.assessments)
      .set({
        overallScore: score.overallScore,
        dimensionScoresJson: score.dimensions,
        approvedSnapshotJson: isApproved
          ? {
              score,
              responses: respRows,
              approvedBy: demoReviewer.name
            }
          : null
      })
      .where(eq(schema.assessments.id, assessment.id));

    if (params.reviewDecision) {
      await db.insert(schema.reviewRecords).values({
        assessmentId: assessment.id,
        reviewerId: demoReviewer.id,
        decision: params.reviewDecision.decision,
        reason: params.reviewDecision.reason,
        createdAt: daysAgo(Math.max(1, params.daysAgoDate - 2))
      });
    }

    return assessment;
  }

  // 5. Create historical + active assessments to populate trends, heatmap, and review queues
  // Historical progression for Customer Service Triage Copilot (Demo)
  await ensureAssessment({
    systemName: 'Customer Service Triage Copilot (Demo)',
    title: 'Q1 2026 Baseline Governance Assessment (Demo)',
    assessmentType: 'pre_deployment',
    status: 'approved',
    daysAgoDate: 165,
    nextReviewDays: 15,
    narrativeSummary:
      'Baseline pre-deployment assessment established Level 2 governance controls prior to limited branch rollout.',
    dimensionBias: { FOCUS: 3, ROLES: 2, AUTHORITY: 2, METRICS: 2, EVALUATION: 2 },
    naCodes: ['A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Approved for controlled pilot with quarterly metric review.'
    }
  });

  await ensureAssessment({
    systemName: 'Customer Service Triage Copilot (Demo)',
    title: 'Q2 2026 Post-Launch Governance Review (Demo)',
    assessmentType: 'periodic_review',
    status: 'approved',
    daysAgoDate: 85,
    nextReviewDays: 45,
    narrativeSummary:
      'Governance maturity improved across Roles and Authority following escalation playbook rollout.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 3, METRICS: 2, EVALUATION: 3 },
    naCodes: ['A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Operational telemetry and sampling checks verified.'
    }
  });

  // AML Transaction Monitoring Scorer (Demo): trend + current high maturity
  await ensureAssessment({
    systemName: 'AML Transaction Monitoring Scorer (Demo)',
    title: 'H1 2026 Model Governance Baseline (Demo)',
    assessmentType: 'periodic_review',
    status: 'approved',
    daysAgoDate: 140,
    nextReviewDays: 40,
    narrativeSummary:
      'Initial high-risk model validation covering model explainability and SAR threshold governance.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 3, METRICS: 3, EVALUATION: 2 },
    naCodes: ['A7', 'A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Model risk committee sign-off attached.'
    }
  });

  const amlCurrent = await ensureAssessment({
    systemName: 'AML Transaction Monitoring Scorer (Demo)',
    title: 'Q4 2026 Annual Independent Re-Assessment (Demo)',
    assessmentType: 'periodic_review',
    status: 'approved',
    daysAgoDate: 20,
    nextReviewDays: 160,
    narrativeSummary:
      'Full Optimising/Defined maturity demonstrated across AML model monitoring, drift alerting, and human override tracking.',
    dimensionBias: { FOCUS: 4, ROLES: 4, AUTHORITY: 4, METRICS: 3, EVALUATION: 4 },
    naCodes: ['A7', 'A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Independent validation and quarterly back-testing evidence confirmed.'
    }
  });

  // Wealth Portfolio Rebalancing Advisor: submitted for four-eyes review
  const wealthSubmitted = await ensureAssessment({
    systemName: 'Wealth Portfolio Rebalancing Advisor (Demo)',
    title: 'Q4 2026 Suitability Guardrail Assessment (Demo)',
    assessmentType: 'post_change',
    status: 'submitted',
    daysAgoDate: 4,
    nextReviewDays: 86,
    narrativeSummary:
      'Post-change assessment following introduction of automated suitability concentration checks.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 3, METRICS: 3, EVALUATION: 3 },
    naCodes: ['A8']
  });

  // Mortgage Credit Pre-Assessment Engine: changes_requested with comments
  const mortgageChanges = await ensureAssessment({
    systemName: 'Mortgage Credit Pre-Assessment Engine (Demo)',
    title: 'Pilot Gate-2 Readiness Review (Demo)',
    assessmentType: 'pre_deployment',
    status: 'changes_requested',
    daysAgoDate: 7,
    nextReviewDays: 23,
    narrativeSummary:
      'Pilot review paused pending stronger fallback handling when OCR confidence drops below threshold.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 2, METRICS: 2, EVALUATION: 2 },
    reviewDecision: {
      decision: 'changes_requested',
      reason:
        'Please attach OCR low-confidence fallback runbook under A3 and document human override latency under M2.'
    }
  });

  // Harbour Health systems
  const radApproved = await ensureAssessment({
    systemName: 'Radiology Triage Prioritisation Engine (Demo)',
    title: 'Q3 2026 Clinical Safety & HSA Review (Demo)',
    assessmentType: 'periodic_review',
    status: 'approved',
    daysAgoDate: 35,
    nextReviewDays: 55,
    narrativeSummary:
      'Strong clinical governance and radiologist override logging; minor action open on subgroup calibration.',
    dimensionBias: { FOCUS: 4, ROLES: 4, AUTHORITY: 3, METRICS: 4, EVALUATION: 3 },
    naCodes: ['A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Clinical Safety Officer and Technical Owner sign-offs verified.'
    }
  });

  const claimsInReview = await ensureAssessment({
    systemName: 'Medical Claims Adjudication Copilot (Demo)',
    title: 'Pilot Expansion Governance Review (Demo)',
    assessmentType: 'pre_deployment',
    status: 'in_review',
    daysAgoDate: 3,
    nextReviewDays: 27,
    narrativeSummary:
      'Evaluating claims copilot readiness prior to expanding from 15 to 80 claims assessors.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 3, METRICS: 2, EVALUATION: 3 },
    naCodes: ['A8']
  });

  await ensureAssessment({
    systemName: 'Discharge Summary Drafting Assistant (Demo)',
    title: 'Initial Clinical Sandbox Assessment (Demo)',
    assessmentType: 'pre_deployment',
    status: 'in_progress',
    daysAgoDate: 2,
    nextReviewDays: 28,
    narrativeSummary: 'Drafting initial Focus, Roles, and Authority responses with ward nursing leads.',
    dimensionBias: { FOCUS: 3, ROLES: 2, AUTHORITY: 2, METRICS: 2, EVALUATION: 2 },
    answeredCount: 22
  });

  await ensureAssessment({
    systemName: 'Member Benefits Eligibility Chatbot (Demo)',
    title: 'Annual Light-Touch Governance Check (Demo)',
    assessmentType: 'periodic_review',
    status: 'approved',
    daysAgoDate: 50,
    nextReviewDays: 315,
    narrativeSummary:
      'Low-risk FAQ chatbot operating within approved guardrails with zero PII retention in prompts.',
    dimensionBias: { FOCUS: 3, ROLES: 3, AUTHORITY: 3, METRICS: 2, EVALUATION: 2 },
    naCodes: ['A7', 'A8'],
    reviewDecision: {
      decision: 'approved',
      reason: 'Proportionate controls verified for low-risk Tier 1 assistant.'
    }
  });

  // 6. Add threaded comments on mortgageChanges and claimsInReview
  const qA3 = questionByCode.get('A3');
  const qM2 = questionByCode.get('M2');
  if (mortgageChanges && qA3) {
    const existingComments = await db
      .select()
      .from(schema.comments)
      .where(eq(schema.comments.assessmentId, mortgageChanges.id))
      .limit(1);

    if (existingComments.length === 0) {
      const [parentComment] = await db
        .insert(schema.comments)
        .values({
          assessmentId: mortgageChanges.id,
          questionId: qA3.id,
          authorId: demoReviewer.id,
          body: 'Could you link the OCR confidence threshold policy and manual routing SLA before we re-open review?',
          createdAt: daysAgo(6),
          updatedAt: daysAgo(6)
        })
        .returning();

      await db.insert(schema.comments).values({
        assessmentId: mortgageChanges.id,
        questionId: qA3.id,
        parentId: parentComment.id,
        authorId: demoUser.id,
        body: 'Updated runbook v1.4 is in progress with Credit Ops; will attach evidence and re-submit by Friday.',
        createdAt: daysAgo(5),
        updatedAt: daysAgo(5)
      });
    }
  }

  if (claimsInReview && qM2) {
    const existingClaimsComments = await db
      .select()
      .from(schema.comments)
      .where(eq(schema.comments.assessmentId, claimsInReview.id))
      .limit(1);

    if (existingClaimsComments.length === 0) {
      await db.insert(schema.comments).values({
        assessmentId: claimsInReview.id,
        questionId: qM2.id,
        authorId: demoReviewer.id,
        body: 'Confirming whether false-denial appeal rate is segmented by inpatient vs outpatient claims.',
        createdAt: daysAgo(2),
        updatedAt: daysAgo(2)
      });
    }
  }

  // 7. Add realistic Remediation Actions across statuses and priorities
  const actionSpecs = [
    {
      systemName: 'AML Transaction Monitoring Scorer (Demo)',
      assessmentId: amlCurrent?.id ?? null,
      questionCode: 'M2',
      title: 'Automate monthly PSI feature-drift alert routing to Model Risk Committee',
      description:
        'Connect Population Stability Index telemetry directly to governance ticketing with a 48-hour triage SLA.',
      priority: 'medium',
      status: 'completed',
      dueDays: -5,
      closureNotes: 'Automated webhook and Jira/ticketing integration verified in production.'
    },
    {
      systemName: 'Mortgage Credit Pre-Assessment Engine (Demo)',
      assessmentId: mortgageChanges?.id ?? null,
      questionCode: 'A3',
      title: 'Implement deterministic fallback queue for OCR confidence below 0.85',
      description:
        'Route low-confidence payslip extractions straight to human credit officers without pre-populating income fields.',
      priority: 'high',
      status: 'open',
      dueDays: 10,
      closureNotes: ''
    },
    {
      systemName: 'Radiology Triage Prioritisation Engine (Demo)',
      assessmentId: radApproved?.id ?? null,
      questionCode: 'E4',
      title: 'Complete annual subgroup sensitivity calibration across portable X-ray units',
      description:
        'Validate sensitivity/specificity parity across newly commissioned mobile imaging hardware.',
      priority: 'high',
      status: 'in_progress',
      dueDays: 18,
      closureNotes: ''
    },
    {
      systemName: 'Medical Claims Adjudication Copilot (Demo)',
      assessmentId: claimsInReview?.id ?? null,
      questionCode: 'A3',
      title: 'Block free-text policy overrides without mandatory supervisor reason code',
      description:
        'Enforce structured reason-code selection when an assessor accepts or rejects copilot exclusion flags.',
      priority: 'critical',
      status: 'open',
      dueDays: -2,
      closureNotes: ''
    },
    {
      systemName: 'Wealth Portfolio Rebalancing Advisor (Demo)',
      assessmentId: wealthSubmitted?.id ?? null,
      questionCode: 'R2',
      title: 'Update quarterly RACI sign-off for Private Wealth Desk AI liaison',
      description:
        'Confirm named alternate escalation owner during year-end leave periods.',
      priority: 'low',
      status: 'open',
      dueDays: 25,
      closureNotes: ''
    }
  ];

  for (const act of actionSpecs) {
    const sys = systemByName.get(act.systemName);
    if (!sys) continue;
    const existing = await db
      .select()
      .from(schema.actions)
      .where(and(eq(schema.actions.aiSystemId, sys.id), eq(schema.actions.title, act.title)))
      .limit(1);
    if (existing.length > 0) continue;

    await db.insert(schema.actions).values({
      aiSystemId: sys.id,
      assessmentId: act.assessmentId,
      questionId: questionByCode.get(act.questionCode)?.id ?? null,
      title: act.title,
      description: act.description,
      ownerId: demoUser.id,
      dueDate: daysFromNow(act.dueDays),
      priority: act.priority,
      status: act.status,
      closureNotes: act.closureNotes,
      createdBy: adminUser?.id ?? demoReviewer.id,
      isDemo: true
    });
  }

  // 8. Add realistic Audit Findings from Marcus Lim (Demo Auditor)
  const findingSpecs = [
    {
      systemName: 'AML Transaction Monitoring Scorer (Demo)',
      assessmentId: amlCurrent?.id ?? null,
      questionCode: 'E4',
      title: 'Quarterly threshold back-test evidence stored outside central repository',
      observation:
        'Two Q2 back-testing workbooks were archived on a shared drive rather than attached to the FRAME evidence register.',
      severity: 'low',
      status: 'resolved',
      managementResponse:
        'All historical back-test artefacts uploaded to FRAME evidence storage and linked to the Q4 assessment.'
    },
    {
      systemName: 'Mortgage Credit Pre-Assessment Engine (Demo)',
      assessmentId: mortgageChanges?.id ?? null,
      questionCode: 'A3',
      title: 'Missing human-override latency metric in pilot monitoring dashboard',
      observation:
        'Override events are logged in application telemetry, but median review time before override is not surfaced in governance reporting.',
      severity: 'high',
      status: 'open',
      managementResponse:
        'Engineering adding override-latency aggregation to the weekly Credit Ops governance feed.'
    },
    {
      systemName: 'Radiology Triage Prioritisation Engine (Demo)',
      assessmentId: radApproved?.id ?? null,
      questionCode: 'M2',
      title: 'Vendor firmware patch notice SLA not explicitly referenced in local SOP',
      observation:
        'Hospital clinical SOP references vendor SLA by title only without specifying the 72-hour critical patch verification window.',
      severity: 'medium',
      status: 'in_review',
      managementResponse:
        'Clinical Engineering drafted SOP amendment v2.1; awaiting Clinical Safety Officer sign-off.'
    }
  ];

  for (const finding of findingSpecs) {
    const sys = systemByName.get(finding.systemName);
    if (!sys) continue;
    const existing = await db
      .select()
      .from(schema.auditFindings)
      .where(
        and(
          eq(schema.auditFindings.aiSystemId, sys.id),
          eq(schema.auditFindings.title, finding.title)
        )
      )
      .limit(1);
    if (existing.length > 0) continue;

    await db.insert(schema.auditFindings).values({
      aiSystemId: sys.id,
      assessmentId: finding.assessmentId,
      questionId: questionByCode.get(finding.questionCode)?.id ?? null,
      auditorId: demoAuditor.id,
      title: finding.title,
      observation: finding.observation,
      severity: finding.severity,
      status: finding.status,
      managementResponse: finding.managementResponse,
      respondedBy: finding.managementResponse ? demoUser.id : null,
      respondedAt: finding.managementResponse ? daysAgo(4) : null
    });
  }

  // 9. Add realistic Checklists for newly added systems
  const preDep = FRAME_CHECKLIST_TEMPLATES[0];
  const op30 = FRAME_CHECKLIST_TEMPLATES[1];
  const checklistTargets = [
    {
      systemName: 'AML Transaction Monitoring Scorer (Demo)',
      template: op30,
      completedCount: op30.items.length,
      signoff: {
        businessOwnerName: 'Head of Financial Crime Compliance',
        businessOwnerDate: '2026-11-15',
        techOwnerName: 'Lead ML Platform Architect',
        techOwnerDate: '2026-11-15',
        governanceOwnerName: 'Priya Nair',
        governanceOwnerDate: '2026-11-16'
      }
    },
    {
      systemName: 'Radiology Triage Prioritisation Engine (Demo)',
      template: op30,
      completedCount: Math.max(4, op30.items.length - 2),
      signoff: {
        businessOwnerName: 'Chief of Diagnostic Imaging',
        businessOwnerDate: '2026-11-01'
      }
    },
    {
      systemName: 'Medical Claims Adjudication Copilot (Demo)',
      template: preDep,
      completedCount: Math.max(6, Math.floor(preDep.items.length * 0.7)),
      signoff: {}
    }
  ];

  for (const cl of checklistTargets) {
    const sys = systemByName.get(cl.systemName);
    if (!sys || !cl.template) continue;
    const existing = await db
      .select()
      .from(schema.checklistRuns)
      .where(
        and(
          eq(schema.checklistRuns.aiSystemId, sys.id),
          eq(schema.checklistRuns.section, cl.template.section)
        )
      )
      .limit(1);
    if (existing.length > 0) continue;

    const allDone = cl.completedCount >= cl.template.items.length;
    await db.insert(schema.checklistRuns).values({
      aiSystemId: sys.id,
      section: cl.template.section,
      title: cl.template.title,
      itemsJson: cl.template.items.map((item, idx) => ({
        code: item.code,
        sectionGroup: item.sectionGroup,
        text: item.text,
        status: idx < cl.completedCount ? 'complete' : 'pending',
        namedIndividual: idx < cl.completedCount ? 'Alex Tan' : undefined,
        completedDate: idx < cl.completedCount ? '2026-11-20' : undefined,
        notes: idx < cl.completedCount ? 'Verified with governance evidence.' : ''
      })),
      signoffJson: cl.signoff,
      completedBy: allDone ? demoUser.id : null,
      completedAt: allDone ? daysAgo(15) : null
    });
  }

  console.log('Rich demo dataset populated successfully.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runRichDemoSeed()
    .then(async () => {
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Rich demo seed failed:', err);
      await pool.end();
      process.exit(1);
    });
}
