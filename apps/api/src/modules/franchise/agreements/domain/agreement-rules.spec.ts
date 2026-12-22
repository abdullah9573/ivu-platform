import {
  REQUIRED_APPROVALS,
  approvalBlocker,
  defaultRightPeriod,
  termsProblem,
} from './agreement-rules.js';

// The agreement rules that need no database (Milestone 1 task 20; FMS-02,
// FMS-06, milestone Q-19). The database triggers hold the same rules for
// every writer; these give a precise answer before the write.

const A = '019b2a01-0000-7000-8000-00000000000a';
const B = '019b2a01-0000-7000-8000-00000000000b';

const TERMS = {
  franchiseType: 'hybrid',
  effectiveFrom: '2027-01-01',
  expiresOn: '2029-12-31',
  renewalNoticeDays: 180,
  services: ['recruitment', 'centre_operations'],
} as const;

describe('agreement terms (FMS-02, FMS-06)', () => {
  it('accepts a hybrid franchise with a centre and a notice inside the term', () => {
    expect(termsProblem(TERMS)).toBeNull();
  });

  it('refuses a term that ends before it starts', () => {
    expect(termsProblem({ ...TERMS, expiresOn: '2026-12-31' })).toBe(
      'franchise.agreement_term_invalid',
    );
  });

  it('refuses a renewal notice that starts before the term does', () => {
    expect(termsProblem({ ...TERMS, expiresOn: '2027-03-01', renewalNoticeDays: 90 })).toBe(
      'franchise.agreement_term_invalid',
    );
  });

  it('refuses an online-only franchise that would run a centre (FMS-02)', () => {
    expect(termsProblem({ ...TERMS, franchiseType: 'online' })).toBe(
      'franchise.service_not_permitted',
    );
    expect(
      termsProblem({ ...TERMS, franchiseType: 'online', services: ['recruitment'] }),
    ).toBeNull();
  });

  it('does not open master franchises in Phase 1 (SRS §27 phase order)', () => {
    expect(termsProblem({ ...TERMS, franchiseType: 'master' })).toBe('franchise.model_not_open');
  });
});

describe('approval (milestone Q-19: two HQ approvals)', () => {
  it('needs two approvals by two different people', () => {
    expect(REQUIRED_APPROVALS).toBe(2);
  });

  const C = '019b2a01-0000-7000-8000-00000000000c';
  const D = '019b2a01-0000-7000-8000-00000000000d';
  const E = '019b2a01-0000-7000-8000-00000000000e';
  const STEPS = { preparedBy: C, evidenceRecordedBy: D, contributors: [C, D, E] } as const;

  it('refuses an approval without signed evidence', () => {
    expect(approvalBlocker({ ...STEPS, hasEvidence: false, approvers: [], caller: A })).toBe(
      'franchise.agreement_evidence_missing',
    );
  });

  it('refuses a second approval by the same person', () => {
    expect(approvalBlocker({ ...STEPS, hasEvidence: true, approvers: [A], caller: A })).toBe(
      'franchise.agreement_already_approved',
    );
  });

  it('lets a second, different person approve', () => {
    expect(approvalBlocker({ ...STEPS, hasEvidence: true, approvers: [A], caller: B })).toBeNull();
  });

  it('never lets the preparer, the evidence recorder or another editor approve (four eyes)', () => {
    for (const caller of [C, D, E]) {
      expect(approvalBlocker({ ...STEPS, hasEvidence: true, approvers: [], caller })).toBe(
        'franchise.approver_is_preparer',
      );
    }
  });
});

describe('default territory right period (FMS-03)', () => {
  it('covers the whole term in UTC days, the end exclusive', () => {
    expect(defaultRightPeriod('2027-01-01', '2029-12-31')).toEqual({
      validFrom: '2027-01-01T00:00:00.000Z',
      validTo: '2030-01-01T00:00:00.000Z',
    });
  });
});
