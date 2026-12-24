import {
  APPEAL_WINDOW_DAYS,
  allowedApplicantActions,
  allowedStaffActions,
  appealOpenUntil,
  type OfferFacts,
} from './offer-rules.js';

// The offers views' action rules (Milestone 1 task 27; CMS-ADM-04, Q-16,
// Decisions 17, 50). The database refuses anything else anyway; these tell
// the screens what to show.

const NOW = new Date('2026-12-24T12:00:00Z');
const ME = '00000000-0000-4000-8000-000000000001';
const APPLICANT = '00000000-0000-4000-8000-000000000002';

function offer(
  status: OfferFacts['status'],
  pendingConditions = 0,
  days = 7,
  failedConditions = 0,
): OfferFacts {
  return {
    status,
    expiresAt: new Date(NOW.getTime() + days * 86_400_000),
    issuedBy: ME,
    decidedBy: null,
    pendingConditions,
    failedConditions,
  };
}

const STAFF = {
  viewer: 'counsellor' as const,
  viewerId: ME,
  applicantId: APPLICANT,
  offerBlocked: false,
  appeals: [],
  independent: false,
  waivers: [],
  waivableConditions: 0,
};

describe('allowedStaffActions (M1-27)', () => {
  it('offers the review, waitlist, rejection and an offer while no offer is live', () => {
    expect(allowedStaffActions({ ...STAFF, status: 'submitted', offers: [] })).toEqual([
      'start_review',
      'waitlist',
      'reject',
      'issue_offer',
    ]);
    expect(allowedStaffActions({ ...STAFF, status: 'waitlisted', offers: [] })).toEqual([
      'start_review',
      'reject',
      'issue_offer',
    ]);
  });

  it('never offers while eligibility or identity blocks it (Decisions 51)', () => {
    expect(
      allowedStaffActions({ ...STAFF, status: 'under_review', offers: [], offerBlocked: true }),
    ).toEqual(['waitlist', 'reject']);
  });

  it('a live offer allows only its withdrawal and its conditions', () => {
    expect(
      allowedStaffActions({ ...STAFF, status: 'offer_made', offers: [offer('issued', 1)] }),
    ).toEqual(['withdraw_offer', 'decide_condition']);
    expect(
      allowedStaffActions({ ...STAFF, status: 'accepted', offers: [offer('accepted', 0)] }),
    ).toEqual([]);
    // An accepted offer with a failed condition may be withdrawn.
    expect(
      allowedStaffActions({
        ...STAFF,
        status: 'accepted',
        offers: [offer('accepted', 0, 7, 1)],
      }),
    ).toEqual(['withdraw_offer']);
  });

  it("nothing on a final application or one's own", () => {
    expect(
      allowedStaffActions({ ...STAFF, status: 'declined', offers: [offer('declined')] }),
    ).toEqual([]);
    expect(
      allowedStaffActions({ ...STAFF, applicantId: ME, status: 'submitted', offers: [] }),
    ).toEqual([]);
  });

  it('lets only an independent HQ officer decide an open appeal (Decisions 50)', () => {
    const hq = {
      ...STAFF,
      viewer: 'hq_officer' as const,
      status: 'rejected' as const,
      offers: [],
      appeals: [{ decisionId: 'd', status: 'submitted' as const, firstUpheldBy: null }],
    };
    expect(allowedStaffActions({ ...hq, independent: true })).toEqual(['decide_appeal']);
    expect(allowedStaffActions({ ...hq, independent: false })).toEqual([]);
    // The first approver never takes the second step (owner decision 2026-12-24).
    expect(
      allowedStaffActions({
        ...hq,
        independent: true,
        appeals: [{ decisionId: 'd', status: 'first_upheld', firstUpheldBy: ME }],
      }),
    ).toEqual([]);
  });
});

describe('the applicant (M1-27, Decisions 17)', () => {
  it('answers an open offer before it expires, never waitlists', () => {
    expect(
      allowedApplicantActions({
        status: 'offer_made',
        offers: [offer('issued')],
        appealUntil: null,
        now: NOW,
      }),
    ).toEqual(['accept_offer', 'decline_offer']);
    expect(
      allowedApplicantActions({
        status: 'offer_made',
        offers: [offer('issued', 0, -1)],
        appealUntil: null,
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('appeals the latest rejection once, within the window', () => {
    const decisions = [{ id: 'r1', toStatus: 'rejected' as const, decidedBy: ME, createdAt: NOW }];
    const until = appealOpenUntil({ status: 'rejected', decisions, appeals: [] });
    expect(until?.getTime()).toBe(NOW.getTime() + APPEAL_WINDOW_DAYS * 86_400_000);
    expect(
      appealOpenUntil({
        status: 'rejected',
        decisions,
        appeals: [{ decisionId: 'r1', status: 'submitted', firstUpheldBy: null }],
      }),
    ).toBeNull();
    expect(appealOpenUntil({ status: 'under_review', decisions, appeals: [] })).toBeNull();
    expect(
      allowedApplicantActions({
        status: 'rejected',
        offers: [],
        appealUntil: until,
        now: new Date(NOW.getTime() + 31 * 86_400_000),
      }),
    ).toEqual([]);
  });
});
