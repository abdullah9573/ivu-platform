import {
  allowedCreditTransferActions,
  creditTransferStatus,
  decidableStatuses,
} from './equivalence-rules.js';

// The read-view rules of the equivalence workflow (Milestone 1 task 56;
// HEF-02: two different approvers, never the requester).

const APPROVER = 'approver-a';
const OTHER = 'approver-b';
const base = {
  viewerId: APPROVER,
  applicantId: 'applicant',
  requestedBy: 'counsellor',
  kind: 'transfer_credit' as const,
  applicationStatus: 'under_review' as const,
  decisions: [],
};

describe('creditTransferStatus', () => {
  it('is submitted before any decision and the latest outcome after', () => {
    expect(creditTransferStatus([])).toBe('submitted');
    expect(
      creditTransferStatus([
        { outcome: 'first_approval', decidedBy: APPROVER },
        { outcome: 'approved', decidedBy: OTHER },
      ]),
    ).toBe('approved');
  });
});

describe('allowedCreditTransferActions', () => {
  it('lets an approver decide an undecided request', () => {
    expect(allowedCreditTransferActions(base)).toEqual(['decide']);
  });

  it('never lets the first approver complete their own approval; a second one may', () => {
    const decisions = [{ outcome: 'first_approval' as const, decidedBy: APPROVER }];
    expect(allowedCreditTransferActions({ ...base, decisions })).toEqual([]);
    expect(allowedCreditTransferActions({ ...base, viewerId: OTHER, decisions })).toEqual([
      'decide',
    ]);
  });

  it('offers nothing after the request is decided', () => {
    expect(
      allowedCreditTransferActions({
        ...base,
        viewerId: OTHER,
        decisions: [{ outcome: 'refused', decidedBy: APPROVER }],
      }),
    ).toEqual([]);
  });

  it('offers nothing to the requester or the applicant', () => {
    expect(allowedCreditTransferActions({ ...base, viewerId: 'counsellor' })).toEqual([]);
    expect(allowedCreditTransferActions({ ...base, viewerId: 'applicant' })).toEqual([]);
  });

  it('decides a foreign credential only while the application is open', () => {
    expect(decidableStatuses('foreign_credential')).not.toContain('offer_made');
    expect(
      allowedCreditTransferActions({
        ...base,
        kind: 'foreign_credential',
        applicationStatus: 'offer_made',
      }),
    ).toEqual([]);
    expect(allowedCreditTransferActions({ ...base, applicationStatus: 'accepted' })).toEqual([
      'decide',
    ]);
    expect(allowedCreditTransferActions({ ...base, applicationStatus: 'withdrawn' })).toEqual([]);
  });
});
