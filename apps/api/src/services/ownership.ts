import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

export async function businessUnitBelongsToOrg(
  organisationId: string,
  businessUnitId: string | null | undefined
): Promise<boolean> {
  if (!businessUnitId) return true;
  const [bu] = await db
    .select({ id: schema.businessUnits.id })
    .from(schema.businessUnits)
    .where(
      and(
        eq(schema.businessUnits.id, businessUnitId),
        eq(schema.businessUnits.organisationId, organisationId)
      )
    )
    .limit(1);
  return Boolean(bu);
}

export async function questionBelongsToQuestionnaire(
  questionId: string,
  questionnaireVersionId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.questions.id })
    .from(schema.questions)
    .innerJoin(schema.dimensions, eq(schema.questions.dimensionId, schema.dimensions.id))
    .where(
      and(
        eq(schema.questions.id, questionId),
        eq(schema.dimensions.questionnaireVersionId, questionnaireVersionId)
      )
    )
    .limit(1);
  return Boolean(row);
}

export async function validateAssessmentAndQuestionForSystem(
  aiSystemId: string,
  assessmentId: string | null | undefined,
  questionId: string | null | undefined
): Promise<{ ok: boolean; error?: string }> {
  if (!assessmentId && !questionId) {
    return { ok: true };
  }
  if (!assessmentId && questionId) {
    return { ok: false, error: 'assessmentId is required when questionId is specified' };
  }

  const [assessment] = await db
    .select({
      id: schema.assessments.id,
      questionnaireVersionId: schema.assessments.questionnaireVersionId
    })
    .from(schema.assessments)
    .where(and(eq(schema.assessments.id, assessmentId!), eq(schema.assessments.aiSystemId, aiSystemId)))
    .limit(1);

  if (!assessment) {
    return { ok: false, error: 'Assessment does not belong to the specified AI system' };
  }

  if (questionId) {
    const validQuestion = await questionBelongsToQuestionnaire(
      questionId,
      assessment.questionnaireVersionId
    );
    if (!validQuestion) {
      return { ok: false, error: 'Question does not belong to the assessment questionnaire' };
    }
  }

  return { ok: true };
}
