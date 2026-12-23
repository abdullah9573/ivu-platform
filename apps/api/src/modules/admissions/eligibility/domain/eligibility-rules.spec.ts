import {
  allowedEligibilityActions,
  currentOutcome,
  type DecisionFacts,
} from './eligibility-rules.js';

// What the eligibility view offers each viewer (Milestone 1 task 26; Q-16,
// OPS-03). The database refuses everything else anyway; these tests pin
// that the screens never offer a local override of not_eligible.

const COUNSELLOR = '019b2a00-0000-7000-8000-000000000001';
const OFFICER = '019b2a00-0000-7000-8000-000000000002';
const APPLICANT = '019b2a00-0000-7000-8000-000000000003';

const ruleNo: DecisionFacts = {
  outcome: 'not_eligible',
  decidedByKind: 'rule',
  decidedBy: COUNSELLOR,
};
const ruleYes: DecisionFacts = {
  outcome: 'eligible',
  decidedByKind: 'rule',
  decidedBy: COUNSELLOR,
};
const requested: DecisionFacts = {
  outcome: 'exception_requested',
  decidedByKind: 'person',
  decidedBy: COUNSELLOR,
};
const refused: DecisionFacts = {
  outcome: 'not_eligible',
  decidedByKind: 'person',
  decidedBy: OFFICER,
};

function actions(
  viewer: 'counsellor' | 'hq_officer',
  decisions: readonly DecisionFacts[],
  overrides: Partial<Parameters<typeof allowedEligibilityActions>[0]> = {},
) {
  return allowedEligibilityActions({
    viewer,
    viewerId: viewer === 'counsellor' ? COUNSELLOR : OFFICER,
    applicantId: APPLICANT,
    status: 'submitted',
    hasRule: true,
    decisions,
    ...overrides,
  });
}

describe('eligibility actions (task 26)', () => {
  it('lets the counsellor record findings and run the rule only before it decides', () => {
    expect(actions('counsellor', [])).toEqual(['record_check', 'evaluate']);
    expect(actions('counsellor', [], { hasRule: false })).toEqual([]);
    expect(actions('counsellor', [ruleYes])).toEqual([]);
  });

  it('offers only an exception request after the rule says not eligible, never an override', () => {
    expect(actions('counsellor', [ruleNo])).toEqual(['request_exception']);
    expect(actions('counsellor', [ruleNo, requested])).toEqual([]);
    // A refused exception is final for the franchise (appeals: task 27).
    expect(actions('counsellor', [ruleNo, requested, refused])).toEqual([]);
  });

  it('lets the HQ officer decide an open request, never their own, and confirm identity', () => {
    expect(actions('hq_officer', [ruleNo, requested])).toEqual([
      'decide_exception',
      'confirm_identity',
    ]);
    expect(actions('hq_officer', [ruleNo])).toEqual(['confirm_identity']);
    // Two different officers approve (owner decision 2026-12-24).
    const firstApproval: DecisionFacts = {
      outcome: 'exception_first_approval',
      decidedByKind: 'person',
      decidedBy: OFFICER,
    };
    expect(actions('hq_officer', [ruleNo, requested, firstApproval])).toEqual(['confirm_identity']);
    expect(
      actions('hq_officer', [ruleNo, requested, firstApproval], {
        viewerId: '019b2a00-0000-7000-8000-000000000004',
      }),
    ).toEqual(['decide_exception', 'confirm_identity']);
    expect(actions('hq_officer', [ruleNo, { ...requested, decidedBy: OFFICER }])).toEqual([
      'confirm_identity',
    ]);
  });

  it('offers nothing on a closed application or on the viewer’s own application', () => {
    expect(actions('counsellor', [], { status: 'withdrawn' })).toEqual([]);
    expect(actions('hq_officer', [ruleNo, requested], { status: 'declined' })).toEqual([]);
    expect(actions('counsellor', [], { applicantId: COUNSELLOR })).toEqual([]);
  });

  it('reads the latest decision as the outcome, pending before the rule', () => {
    expect(currentOutcome([])).toBe('pending');
    expect(currentOutcome([ruleNo, requested])).toBe('exception_requested');
  });
});
