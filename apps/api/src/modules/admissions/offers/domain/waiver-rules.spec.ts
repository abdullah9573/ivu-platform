import { allowedStaffActions, type OfferFacts } from './offer-rules.js';
import {
  conditionViewStatus,
  mayDecideWaiver,
  waiverStatus,
  type WaiverFacts,
} from './waiver-rules.js';

// The condition waiver view rules (Milestone 1 task 27b; CMS-ADM-04,
// Decisions 55; owner decision 2026-12-24: two different HQ people, never
// the requester). The database refuses anything else anyway; these tell the
// screens what to show.

const NOW = new Date('2026-12-24T12:00:00Z');
const COUNSELLOR = '00000000-0000-4000-8000-000000000001';
const APPLICANT = '00000000-0000-4000-8000-000000000002';
const OFFICER_A = '00000000-0000-4000-8000-000000000003';
const OFFICER_B = '00000000-0000-4000-8000-000000000004';

function offer(status: OfferFacts['status'], pendingConditions = 1): OfferFacts {
  return {
    status,
    expiresAt: new Date(NOW.getTime() + 7 * 86_400_000),
    issuedBy: COUNSELLOR,
    decidedBy: null,
    pendingConditions,
    failedConditions: 0,
  };
}

const BASE = {
  applicantId: APPLICANT,
  offerBlocked: false,
  appeals: [],
  independent: false,
};

describe('waiverStatus (M1-27b)', () => {
  it('follows the last step while the condition is pending and the offer live', () => {
    expect(waiverStatus([{ step: 'requested', decidedBy: COUNSELLOR }], true, true)).toBe(
      'requested',
    );
    expect(
      waiverStatus(
        [
          { step: 'requested', decidedBy: COUNSELLOR },
          { step: 'first_approval', decidedBy: OFFICER_A },
        ],
        true,
        true,
      ),
    ).toBe('first_approved');
  });

  it('keeps a decided waiver as decided, and an open one lapses with its condition or offer', () => {
    const approved = [
      { step: 'requested' as const, decidedBy: COUNSELLOR },
      { step: 'first_approval' as const, decidedBy: OFFICER_A },
      { step: 'approved' as const, decidedBy: OFFICER_B },
    ];
    expect(waiverStatus(approved, false, true)).toBe('approved');
    expect(
      waiverStatus(
        [
          { step: 'requested', decidedBy: COUNSELLOR },
          { step: 'refused', decidedBy: OFFICER_A },
        ],
        true,
        false,
      ),
    ).toBe('refused');
    expect(waiverStatus([{ step: 'requested', decidedBy: COUNSELLOR }], false, true)).toBe(
      'lapsed',
    );
    expect(waiverStatus([{ step: 'requested', decidedBy: COUNSELLOR }], true, false)).toBe(
      'lapsed',
    );
  });

  it('a waiver without its request is a bug', () => {
    expect(() => waiverStatus([], true, true)).toThrow('admissions.waiver_without_request');
  });
});

describe('mayDecideWaiver (owner decision 2026-12-24)', () => {
  const requested: WaiverFacts = {
    status: 'requested',
    requestedBy: COUNSELLOR,
    firstApprovedBy: null,
  };

  it('never the requester, never the first approver for the second step', () => {
    expect(mayDecideWaiver(requested, OFFICER_A)).toBe(true);
    expect(mayDecideWaiver(requested, COUNSELLOR)).toBe(false);
    const first: WaiverFacts = {
      ...requested,
      status: 'first_approved',
      firstApprovedBy: OFFICER_A,
    };
    expect(mayDecideWaiver(first, OFFICER_A)).toBe(false);
    expect(mayDecideWaiver(first, OFFICER_B)).toBe(true);
  });

  it('nothing on a decided or lapsed waiver', () => {
    for (const status of ['approved', 'refused', 'lapsed'] as const) {
      expect(mayDecideWaiver({ ...requested, status }, OFFICER_A)).toBe(false);
    }
  });
});

describe('conditionViewStatus (M1-27b)', () => {
  it('shows a condition met by waiver as waived, everything else as stored', () => {
    expect(conditionViewStatus('met', 'waiver')).toBe('waived');
    expect(conditionViewStatus('met', 'post')).toBe('met');
    expect(conditionViewStatus('pending', null)).toBe('pending');
    expect(conditionViewStatus('failed', 'document')).toBe('failed');
  });
});

describe('waiver actions in allowedStaffActions (M1-27b)', () => {
  it('lets the counsellor request a waiver of an unwaived pending condition of a live offer', () => {
    const counsellor = {
      ...BASE,
      viewer: 'counsellor' as const,
      viewerId: COUNSELLOR,
      status: 'offer_made' as const,
      offers: [offer('issued')],
      waivers: [],
    };
    expect(allowedStaffActions({ ...counsellor, waivableConditions: 1 })).toEqual([
      'withdraw_offer',
      'decide_condition',
      'request_condition_waiver',
    ]);
    expect(allowedStaffActions({ ...counsellor, waivableConditions: 0 })).toEqual([
      'withdraw_offer',
      'decide_condition',
    ]);
  });

  it('the counsellor never decides a waiver; the HQ officer decides only for another requester', () => {
    const waiver: WaiverFacts = {
      status: 'requested',
      requestedBy: COUNSELLOR,
      firstApprovedBy: null,
    };
    const counsellor = {
      ...BASE,
      viewer: 'counsellor' as const,
      viewerId: COUNSELLOR,
      status: 'accepted' as const,
      offers: [offer('accepted')],
      waivers: [waiver],
      waivableConditions: 0,
    };
    expect(allowedStaffActions(counsellor)).not.toContain('decide_condition_waiver');
    const hq = { ...counsellor, viewer: 'hq_officer' as const, viewerId: OFFICER_A };
    expect(allowedStaffActions(hq)).toEqual(['decide_condition_waiver']);
    expect(
      allowedStaffActions({
        ...hq,
        waivers: [{ ...waiver, status: 'first_approved', firstApprovedBy: OFFICER_A }],
      }),
    ).toEqual([]);
    // Never on the officer's own application.
    expect(allowedStaffActions({ ...hq, applicantId: OFFICER_A })).toEqual([]);
  });
});
