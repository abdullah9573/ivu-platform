import { CallScopeSchema, ModelCallBodySchema, ModelCallRequestSchema } from '../index.js';

// The AI gateway call contract (Milestone 2 task 17): strict body (no model
// or provider field a caller could pick), bounded messages, and a student
// run only for the student's own session.

const TENANT = '019b2a00-0000-7000-8000-000000000001';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const VERSION = '019b2a00-0000-7000-8000-000000000003';

const tutoring = {
  tenantId: TENANT,
  personId: STUDENT,
  studentId: STUDENT,
  purpose: 'tutoring',
  agentConfigVersionId: VERSION,
  messages: [{ role: 'user', content: 'Explain photosynthesis.' }],
} as const;

describe('model call contract (Milestone 2 task 17)', () => {
  it('accepts a student tutoring call and fills the defaults', () => {
    const parsed = ModelCallRequestSchema.parse(tutoring);
    expect(parsed.redactTerms).toEqual([]);
    expect(parsed.maxOutputTokens).toBe(1024);
    expect(parsed.conversationId).toBeNull();
  });

  it('refuses a model, provider or any unknown field', () => {
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, modelId: 'other' }).success).toBe(false);
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, provider: 'x' }).success).toBe(false);
  });

  it('refuses a student run from another person or with no student', () => {
    const other = '019b2a00-0000-7000-8000-000000000009';
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, personId: other }).success).toBe(false);
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, studentId: null }).success).toBe(false);
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, purpose: 'grading' }).success).toBe(
      false,
    );
  });

  it('accepts a service call about no student', () => {
    const call = { ...tutoring, purpose: 'lesson_draft', personId: null, studentId: null };
    expect(ModelCallRequestSchema.safeParse(call).success).toBe(true);
  });

  it('bounds the messages and the output', () => {
    const long = { role: 'user', content: 'x'.repeat(20_001) };
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, messages: [long] }).success).toBe(false);
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, messages: [] }).success).toBe(false);
    expect(ModelCallRequestSchema.safeParse({ ...tutoring, maxOutputTokens: 4097 }).success).toBe(
      false,
    );
  });
});

describe('signed call scope and body (Milestone 2 task 18a)', () => {
  it('keeps the scope out of the body', () => {
    const body = { agentConfigVersionId: VERSION, messages: [{ role: 'user', content: 'Hi' }] };
    expect(ModelCallBodySchema.safeParse(body).success).toBe(true);
    expect(ModelCallBodySchema.safeParse({ ...body, tenantId: TENANT }).success).toBe(false);
    expect(ModelCallBodySchema.safeParse({ ...body, purpose: 'tutoring' }).success).toBe(false);
  });

  it('runs an evaluation about no person', () => {
    const evaluation = { tenantId: TENANT, personId: null, studentId: null, purpose: 'evaluation' };
    expect(CallScopeSchema.safeParse(evaluation).success).toBe(true);
    expect(CallScopeSchema.safeParse({ ...evaluation, personId: STUDENT }).success).toBe(false);
  });
});
