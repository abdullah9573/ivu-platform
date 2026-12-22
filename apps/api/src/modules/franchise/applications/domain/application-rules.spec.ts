import { readFileSync } from 'node:fs';
import { FranchiseApplicationStatusSchema, FranchiseModelSchema } from '@ivu/contracts';
import {
  APPLICATION_STATUSES,
  SEPARATE_REVIEWER_CHECKS,
  APPLICATION_TRANSITIONS,
  DUE_DILIGENCE_CHECK_TYPES,
  FINAL_APPLICATION_STATUSES,
  PHASE_ONE_MODELS,
  REQUIRED_DOCUMENT_KINDS,
  applicationTransition,
  decisionBlocker,
  missingForSubmission,
  ownerListProblem,
  proposedTypeOf,
  recordBlocker,
  type CheckState,
} from './application-rules.js';

// The franchise application rules (Milestone 1 task 19; FMS-05, FMS-08).

const MIGRATION = readFileSync(
  new URL(
    '../../../../../db/migrations/franchise/20261222110150_franchise_application_rules.pre.sql',
    import.meta.url,
  ),
  'utf8',
);

const REVIEWER = '019b2a00-0000-7000-8000-0000000000a1';
const DECIDER = '019b2a00-0000-7000-8000-0000000000a2';
const SECOND_REVIEWER = '019b2a00-0000-7000-8000-0000000000a3';
const OPENER = '019b2a00-0000-7000-8000-0000000000a4';

/** Four checks; the legal one by a second reviewer, as the rules require. */
function checks(status: CheckState['status'], reviewer: string | null = REVIEWER): CheckState[] {
  return DUE_DILIGENCE_CHECK_TYPES.map((checkType) => ({
    checkType,
    status,
    openedBy: OPENER,
    reviewerPersonId:
      status === 'pending' ? null : checkType === 'legal' ? SECOND_REVIEWER : reviewer,
  }));
}

describe('franchise application status steps (FMS-08)', () => {
  it('knows exactly the contract statuses', () => {
    expect([...APPLICATION_STATUSES]).toEqual([...FranchiseApplicationStatusSchema.options]);
  });

  it('allows only the listed steps and refuses every other pair', () => {
    for (const from of APPLICATION_STATUSES) {
      for (const to of APPLICATION_STATUSES) {
        const listed = APPLICATION_TRANSITIONS.some((step) => step.from === from && step.to === to);
        expect(applicationTransition(from, to) !== undefined).toBe(listed);
      }
    }
  });

  it('never leaves a final status', () => {
    for (const from of FINAL_APPLICATION_STATUSES) {
      expect(APPLICATION_TRANSITIONS.filter((step) => step.from === from)).toEqual([]);
    }
  });

  it('lets only the applicant submit and withdraw, and only HQ review and decide', () => {
    for (const step of APPLICATION_TRANSITIONS) {
      const applicantStep = step.to === 'submitted' || step.to === 'withdrawn';
      expect(step.actor).toBe(applicantStep ? 'applicant' : 'hq');
    }
  });

  it('approves only from due diligence (no approval without checks)', () => {
    expect(applicationTransition('submitted', 'approved')).toBeUndefined();
    expect(applicationTransition('draft', 'approved')).toBeUndefined();
    expect(applicationTransition('due_diligence', 'approved')?.actor).toBe('hq');
  });

  it('matches the steps of the database trigger', () => {
    // The trigger names each allowed step; a step only one side knows is a bug.
    expect(MIGRATION).toContain("OLD.status = 'draft' AND NEW.status = 'submitted'");
    expect(MIGRATION).toContain(
      "NEW.status = 'withdrawn' AND OLD.status IN ('draft', 'submitted', 'due_diligence')",
    );
    expect(MIGRATION).toContain("OLD.status = 'submitted' AND NEW.status = 'due_diligence'");
    expect(MIGRATION).toContain("AND OLD.status IN ('submitted', 'due_diligence')");
    expect(MIGRATION).toContain("AND (NEW.status = 'rejected' OR OLD.status = 'due_diligence')");
  });
});

describe('franchise models (SRS §27 phase order)', () => {
  it('opens the direct models only in Phase 1', () => {
    expect([...PHASE_ONE_MODELS].sort()).toEqual(
      FranchiseModelSchema.options.filter((model) => model !== 'master').sort(),
    );
  });

  it('asks for a master franchise tenant only for the master model', () => {
    expect(proposedTypeOf('master')).toBe('master_franchise');
    for (const model of PHASE_ONE_MODELS) expect(proposedTypeOf(model)).toBe('franchise');
  });
});

describe('beneficial owners (FMS-05)', () => {
  it('accepts shares up to 100 percent and one applicant owner', () => {
    expect(
      ownerListProblem([
        { ownershipBasisPoints: 6000, isApplicant: true },
        { ownershipBasisPoints: 4000, isApplicant: false },
      ]),
    ).toBeNull();
  });

  it('refuses shares over 100 percent, two applicant owners and too many owners', () => {
    expect(
      ownerListProblem([
        { ownershipBasisPoints: 6000, isApplicant: false },
        { ownershipBasisPoints: 4001, isApplicant: false },
      ]),
    ).toBe('franchise.owners_exceed_total');
    expect(
      ownerListProblem([
        { ownershipBasisPoints: 10, isApplicant: true },
        { ownershipBasisPoints: 10, isApplicant: true },
      ]),
    ).toBe('franchise.owners_two_applicants');
    expect(
      ownerListProblem(
        Array.from({ length: 21 }, () => ({ ownershipBasisPoints: 1, isApplicant: false })),
      ),
    ).toBe('franchise.owners_too_many');
  });
});

describe('submission completeness (FMS-05)', () => {
  const complete = {
    registrationNumber: 'EX-12345',
    city: 'Example City',
    owners: [{ ownershipBasisPoints: 10000, isApplicant: true }],
    documentKinds: [...REQUIRED_DOCUMENT_KINDS],
  };

  it('accepts a complete draft', () => {
    expect(missingForSubmission(complete)).toEqual([]);
  });

  it('names every missing item', () => {
    expect(
      missingForSubmission({
        registrationNumber: null,
        city: null,
        owners: [],
        documentKinds: ['other'],
      }),
    ).toEqual([
      'registration_number',
      'city',
      'owners',
      ...REQUIRED_DOCUMENT_KINDS.map((kind) => `document_${kind}`),
    ]);
  });

  it('needs every required kind, whatever else is attached', () => {
    for (const kind of REQUIRED_DOCUMENT_KINDS) {
      const kinds = REQUIRED_DOCUMENT_KINDS.filter((other) => other !== kind);
      expect(missingForSubmission({ ...complete, documentKinds: [...kinds, 'other'] })).toEqual([
        `document_${kind}`,
      ]);
    }
  });

  it('matches the required kinds of the database trigger', () => {
    expect(MIGRATION).toContain(
      "AND d.kind IN ('legal_entity', 'business_plan', 'reference', 'funding',\n                          'jurisdictional')) < 5",
    );
    expect(REQUIRED_DOCUMENT_KINDS).toHaveLength(5);
  });
});

describe('approval and rejection (FMS-05; approver != reviewer)', () => {
  it('approves only when all four checks passed and the decider recorded none', () => {
    expect(decisionBlocker(checks('passed'), DECIDER)).toBeNull();
  });

  it('blocks approval while any check is pending or failed (incomplete or failed check)', () => {
    expect(decisionBlocker(checks('pending'), DECIDER)).toBe('franchise.checks_not_passed');
    const oneFailed = checks('passed').map((check, index) =>
      index === 0 ? { ...check, status: 'failed' as const } : check,
    );
    expect(decisionBlocker(oneFailed, DECIDER)).toBe('franchise.checks_not_passed');
    expect(decisionBlocker(checks('passed').slice(1), DECIDER)).toBe('franchise.checks_not_passed');
  });

  it('refuses a decider who recorded a check, for approval and for rejection', () => {
    expect(decisionBlocker(checks('passed', DECIDER), DECIDER)).toBe(
      'franchise.decider_is_reviewer',
    );
    expect(decisionBlocker(checks('failed', DECIDER), DECIDER, true)).toBe(
      'franchise.decider_is_reviewer',
    );
  });

  it('lets a decider who recorded nothing reject whatever the checks say', () => {
    expect(decisionBlocker(checks('failed'), DECIDER, true)).toBeNull();
    expect(decisionBlocker(checks('pending'), DECIDER, true)).toBeNull();
  });
});

describe('separation of duties (owner decision 2026-12-22)', () => {
  it('lets one person record either the legal or the finance check, never both', () => {
    expect([...SEPARATE_REVIEWER_CHECKS].sort()).toEqual(['finance', 'legal']);
    const recorded: CheckState[] = [
      { checkType: 'legal', status: 'passed', openedBy: OPENER, reviewerPersonId: REVIEWER },
      { checkType: 'finance', status: 'pending', openedBy: OPENER, reviewerPersonId: null },
    ];
    expect(recordBlocker(recorded, 'finance', REVIEWER)).toBe('franchise.check_same_reviewer');
    expect(recordBlocker(recorded, 'finance', SECOND_REVIEWER)).toBeNull();
    // Risk and academic have no such pairing.
    expect(recordBlocker(recorded, 'risk', REVIEWER)).toBeNull();
    expect(recordBlocker(recorded, 'academic', REVIEWER)).toBeNull();
  });

  it('needs at least two reviewers before approval', () => {
    const oneReviewer = DUE_DILIGENCE_CHECK_TYPES.map((checkType) => ({
      checkType,
      status: 'passed' as const,
      openedBy: OPENER,
      reviewerPersonId: REVIEWER,
    }));
    expect(decisionBlocker(oneReviewer, DECIDER)).toBe('franchise.checks_one_reviewer');
  });

  it('refuses the person who opened due diligence, for approval and for rejection', () => {
    expect(decisionBlocker(checks('passed'), OPENER)).toBe('franchise.decider_opened_review');
    expect(decisionBlocker(checks('pending'), OPENER, true)).toBe(
      'franchise.decider_opened_review',
    );
  });

  it('matches the rules of the database triggers', () => {
    expect(MIGRATION).toContain('franchise.check_same_reviewer');
    expect(MIGRATION).toContain('franchise.decider_opened_review');
    expect(MIGRATION).toContain('franchise.checks_one_reviewer');
  });
});

describe('approval fails closed on the reviewer pairing (commit security review of PR #72)', () => {
  it('refuses approval when one person recorded both the legal and the finance check', () => {
    const paired = DUE_DILIGENCE_CHECK_TYPES.map((checkType) => ({
      checkType,
      status: 'passed' as const,
      openedBy: OPENER,
      reviewerPersonId: checkType === 'risk' ? SECOND_REVIEWER : REVIEWER,
    }));
    expect(decisionBlocker(paired, DECIDER)).toBe('franchise.check_same_reviewer');
  });

  it('locks the application row for every check write in the database', () => {
    expect(MIGRATION).not.toContain('FOR SHARE');
    expect(MIGRATION).toContain("AND l.check_type = 'legal' AND f.check_type = 'finance'");
  });
});
