import { LifecycleBlockerSchema, OnboardingTaskCodeSchema } from '@ivu/contracts';
import { staffCheckProblem } from '../application/staff-checks.js';
import {
  LIFECYCLE_BLOCKERS,
  ONBOARDING_TASK_CODES,
  enrolmentRoseBeyondLimit,
  fundingOutcome,
  rechecksDue,
  requiredFunding,
  taskEntryProblem,
  txtProvesControl,
  verificationRecordName,
  verificationRecordValue,
} from './onboarding-rules.js';

// The pure onboarding rules (Milestone 1 task 21; FMS-07, OPS-05, HEF-12;
// Decisions 30, 37 and 44). The database holds the same rules; its tests
// are in src/franchise-onboarding.int.spec.ts.

describe('the checklist (FMS-07, Decisions 30)', () => {
  it('lists the same items as the contract', () => {
    expect([...ONBOARDING_TASK_CODES].sort()).toEqual([...OnboardingTaskCodeSchema.options].sort());
    expect([...LIFECYCLE_BLOCKERS].sort()).toEqual([...LifecycleBlockerSchema.options].sort());
  });

  it('allows not applicable only for the payment configuration and HEF-15 (Q-8, Q-14)', () => {
    expect(
      taskEntryProblem({
        code: 'payment_configuration',
        status: 'not_applicable',
        reasonCode: 'hq_collects',
      }),
    ).toBeNull();
    expect(
      taskEntryProblem({
        code: 'staff_training',
        status: 'not_applicable',
        reasonCode: 'x_reason',
      }),
    ).toBe('franchise.onboarding_not_applicable_refused');
  });

  it('needs evidence for compliance and HEF items, and a reason unless done', () => {
    expect(taskEntryProblem({ code: 'hef_01_degree_authority', status: 'done' })).toBe(
      'franchise.onboarding_evidence_missing',
    );
    expect(taskEntryProblem({ code: 'staff_identities', status: 'reopened' })).toBe(
      'franchise.onboarding_reason_missing',
    );
    expect(
      taskEntryProblem({ code: 'refund_rules', status: 'reopened', reasonCode: 'needs_update' }),
    ).toBeNull();
  });
});

describe('teach-out funding (HEF-12, Decisions 37)', () => {
  it('requires the larger of the term cost and six months of delivery cost', () => {
    expect(requiredFunding(500_00n, 300_00n)).toBe(500_00n);
    expect(requiredFunding(100_00n, 300_00n)).toBe(300_00n);
  });

  it('is sufficient at exactly the requirement and a shortfall one minor unit below', () => {
    expect(fundingOutcome(300_00n, 100_00n, 300_00n)).toBe('sufficient');
    expect(fundingOutcome(299_99n, 100_00n, 300_00n)).toBe('shortfall');
  });

  it('keeps amounts beyond 2^53 exact (bigint minor units)', () => {
    const big = 9_007_199_254_740_993n;
    expect(fundingOutcome(big, big - 1n, 0n)).toBe('sufficient');
    expect(fundingOutcome(big - 1n, big, 0n)).toBe('shortfall');
  });
});

describe('funding re-checks (Decisions 44)', () => {
  const candidate = {
    tenantId: '019b2a01-0000-7000-8000-00000000a001',
    checkId: '019b2a01-0000-7000-8000-00000000c001',
    submittedAt: new Date('2027-01-10T09:00:00Z'),
    enrolledCount: 100,
  };

  it('counts a rise of more than 20% only', () => {
    expect(enrolmentRoseBeyondLimit(100, 120)).toBe(false);
    expect(enrolmentRoseBeyondLimit(100, 121)).toBe(true);
    expect(enrolmentRoseBeyondLimit(0, 1)).toBe(true);
    expect(enrolmentRoseBeyondLimit(0, 0)).toBe(false);
  });

  it('opens one re-check per term that started after the check, by today', () => {
    const terms = [
      { sessionId: 'term-before', startsOn: '2027-01-10' },
      { sessionId: 'term-started', startsOn: '2027-02-01' },
      { sessionId: 'term-later', startsOn: '2027-06-01' },
    ];
    expect(rechecksDue(candidate, terms, '2027-03-01', null)).toEqual([
      {
        tenantId: candidate.tenantId,
        trigger: 'term_start',
        triggerRef: 'term-started',
        enrolledCount: null,
      },
    ]);
  });

  it('opens an enrolment re-check against the last check when the count rose above 20%', () => {
    expect(rechecksDue(candidate, [], '2027-03-01', 121)).toEqual([
      {
        tenantId: candidate.tenantId,
        trigger: 'enrolment_rise',
        triggerRef: candidate.checkId,
        enrolledCount: 121,
      },
    ]);
    expect(rechecksDue(candidate, [], '2027-03-01', 120)).toEqual([]);
  });
});

describe('domain verification (FMS-07)', () => {
  const token = 'a'.repeat(43);

  it('reads the token from the _ivu-verification TXT record, joined from its strings', () => {
    expect(verificationRecordName('learn.example.com')).toBe('_ivu-verification.learn.example.com');
    expect(txtProvesControl([['ivu-verification=', token]], token)).toBe(true);
    expect(txtProvesControl([[verificationRecordValue(token)]], token)).toBe(true);
  });

  it('refuses another value, a prefix or no record', () => {
    expect(txtProvesControl([[verificationRecordValue('b'.repeat(43))]], token)).toBe(false);
    expect(txtProvesControl([[`${verificationRecordValue(token)} extra`]], token)).toBe(false);
    expect(txtProvesControl([], token)).toBe(false);
  });
});

describe('staff checks (OPS-05)', () => {
  const base = {
    membershipId: '019b2a01-0000-7000-8000-00000000b001',
    checkedOn: '2027-01-10',
  } as const;

  it('never takes a background check document (special-category data)', () => {
    expect(
      staffCheckProblem({
        ...base,
        kind: 'background_check',
        outcome: 'passed',
        evidenceFileId: '019b2a01-0000-7000-8000-00000000f001',
      }),
    ).toBe('franchise.staff_check_document_refused');
  });

  it('allows not applicable only for a background check, with a reason', () => {
    expect(
      staffCheckProblem({
        ...base,
        kind: 'training',
        outcome: 'not_applicable',
        reasonCode: 'x_law',
      }),
    ).toBe('franchise.staff_check_not_applicable_refused');
    expect(
      staffCheckProblem({ ...base, kind: 'background_check', outcome: 'not_applicable' }),
    ).toBe('franchise.staff_check_reason_missing');
  });

  it('needs evidence for a passed training and an expiry after the check', () => {
    expect(staffCheckProblem({ ...base, kind: 'training', outcome: 'passed' })).toBe(
      'franchise.staff_check_evidence_missing',
    );
    expect(
      staffCheckProblem({
        ...base,
        kind: 'training',
        outcome: 'passed',
        evidenceFileId: '019b2a01-0000-7000-8000-00000000f001',
        expiresOn: '2027-01-10',
      }),
    ).toBe('franchise.staff_check_expiry_invalid');
  });
});
