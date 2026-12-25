import {
  ERASURE_RETENTION_CATEGORIES,
  ERASURE_TARGETS,
  RequestRuleError,
  allowedRequestActions,
  extendedDueAt,
  planErasure,
  type RetentionRuleFacts,
} from './request-rules.js';

// Request rules on the API side (Milestone 1 task 46; SEC-08): the erasure
// plan keeps exactly what a retention rule keeps (lawful retention
// exceptions), the deadline moves once within three months, and the
// officer's screen is offered the next steps. The database guard is the
// wall; privacy.int.spec.ts tests it.

const RULES: RetentionRuleFacts[] = [
  {
    id: 'r-fin',
    dataCategory: 'financial_records',
    legalBasis: 'legal_obligation',
    keepForMonths: 84,
  },
  { id: 'r-aud', dataCategory: 'audit_log', legalBasis: 'legal_obligation', keepForMonths: 84 },
  {
    id: 'r-acad',
    dataCategory: 'academic_record',
    legalBasis: 'legal_obligation',
    keepForMonths: null,
  },
];

describe('the erasure plan (SEC-08 lawful retention exception)', () => {
  it('erases the identity, its account and its key, and keeps what a retention rule keeps', () => {
    expect(planErasure(RULES)).toEqual([
      {
        target: 'core_identity',
        action: 'erase',
        manual: false,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'keycloak',
        action: 'erase',
        manual: true,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'key_store',
        action: 'shred',
        manual: false,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'franchise_application',
        action: 'erase',
        manual: true,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'files',
        action: 'erase',
        manual: true,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'invitations',
        action: 'erase',
        manual: true,
        retentionRuleId: null,
        exemptionCode: null,
      },
      {
        target: 'finance',
        action: 'keep',
        manual: false,
        retentionRuleId: 'r-fin',
        exemptionCode: 'legal_obligation',
      },
      {
        target: 'audit',
        action: 'keep',
        manual: false,
        retentionRuleId: 'r-aud',
        exemptionCode: 'legal_obligation',
      },
      {
        target: 'academic_record',
        action: 'keep',
        manual: false,
        retentionRuleId: 'r-acad',
        exemptionCode: 'legal_obligation',
      },
    ]);
  });

  it('plans every one of the nine targets the database plan check counts', () => {
    expect(ERASURE_TARGETS).toHaveLength(9);
  });

  it('refuses a plan when a kept category has no rule (nothing is kept or erased on a guess)', () => {
    expect(() => planErasure(RULES.slice(1))).toThrow(RequestRuleError);
    // A country rule next to the default cannot be resolved yet (TEN-06).
    expect(() => planErasure([...RULES, { ...RULES[0]!, id: 'r-fin-xa' }])).toThrow(
      RequestRuleError,
    );
    expect(ERASURE_RETENTION_CATEGORIES).toEqual([
      'financial_records',
      'audit_log',
      'academic_record',
    ]);
  });
});

describe('deadline extension', () => {
  const received = new Date('2027-01-01T00:00:00.000Z');
  const due = new Date('2027-01-31T00:00:00.000Z');

  it('moves the deadline by the days asked, at most three months after receipt', () => {
    expect(extendedDueAt(received, due, 60).toISOString()).toBe('2027-04-01T00:00:00.000Z');
    expect(() => extendedDueAt(received, due, 61)).toThrow(RequestRuleError);
    expect(() => extendedDueAt(received, due, 0)).toThrow(RequestRuleError);
  });
});

describe("the officer's next steps", () => {
  const base = {
    receivedVia: 'self_service',
    intakeApproved: false,
    extended: false,
    held: false,
  } as const;

  it('asks a second officer to accept a request recorded for someone else first', () => {
    expect(
      allowedRequestActions({ ...base, kind: 'erase', status: 'received', receivedVia: 'email' }),
    ).toEqual(['accept_intake', 'extend', 'reject']);
    expect(
      allowedRequestActions({
        ...base,
        kind: 'erase',
        status: 'received',
        receivedVia: 'email',
        intakeApproved: true,
      }),
    ).toEqual(['verify_identity', 'extend', 'reject']);
  });

  it('offers the step of each kind and nothing on a closed request', () => {
    expect(allowedRequestActions({ ...base, kind: 'access', status: 'in_progress' })).toEqual([
      'prepare_export',
      'extend',
      'reject',
    ]);
    expect(allowedRequestActions({ ...base, kind: 'erase', status: 'awaiting_approval' })).toEqual([
      'approve_erasure',
      'extend',
      'reject',
    ]);
    expect(allowedRequestActions({ ...base, kind: 'erase', status: 'approved' })).toEqual([
      'resume_erasure',
    ]);
    // A later hold: the erasure may also be closed as refused (task 67c follow-ups).
    expect(
      allowedRequestActions({ ...base, kind: 'erase', status: 'approved', held: true }),
    ).toEqual(['resume_erasure', 'close_held_erasure']);
    expect(allowedRequestActions({ ...base, kind: 'access', status: 'completed' })).toEqual([]);
    expect(
      allowedRequestActions({ ...base, kind: 'rectify', status: 'in_progress', extended: true }),
    ).toEqual(['complete_rectification', 'reject']);
  });
});
