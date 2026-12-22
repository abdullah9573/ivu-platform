import {
  ApproveAgreementVersionRequestSchema,
  CreateAgreementVersionRequestSchema,
  GrantTerritoryRightRequestSchema,
  UpdateAgreementVersionRequestSchema,
} from '../index.js';

// The agreement contracts (Milestone 1 task 20; FMS-02, FMS-03, FMS-06;
// threat model API-1, API-4): the server owns statuses, preparers and
// approvers, so the request schemas refuse them.

const PROGRAM = '019b2a01-0000-7000-8000-000000000401';
const TERRITORY = '019b2a01-0000-7000-8000-000000000501';
const APPROVAL = { rowVersion: 3, signedFileId: '019b2a01-0000-7000-8000-000000000601' };

const DRAFT = {
  franchiseType: 'hybrid',
  effectiveFrom: '2027-01-01',
  expiresOn: '2029-12-31',
  renewalNoticeDays: 180,
  programs: [{ programId: PROGRAM, capacity: 200 }],
  services: ['recruitment', 'centre_operations'],
} as const;

describe('franchise agreement contracts (FMS-06, API-4)', () => {
  it('accepts a draft and refuses server-owned fields such as a status or an approver (API-1)', () => {
    expect(CreateAgreementVersionRequestSchema.safeParse(DRAFT).success).toBe(true);
    for (const extra of [{ status: 'signed' }, { preparedBy: PROGRAM }, { tenantId: PROGRAM }]) {
      expect(CreateAgreementVersionRequestSchema.safeParse({ ...DRAFT, ...extra }).success).toBe(
        false,
      );
    }
  });

  it('refuses a program or a service named twice', () => {
    expect(
      CreateAgreementVersionRequestSchema.safeParse({
        ...DRAFT,
        programs: [{ programId: PROGRAM }, { programId: PROGRAM }],
      }).success,
    ).toBe(false);
    expect(
      CreateAgreementVersionRequestSchema.safeParse({
        ...DRAFT,
        services: ['recruitment', 'recruitment'],
      }).success,
    ).toBe(false);
  });

  it('needs a row version and at least one change to update a draft', () => {
    expect(UpdateAgreementVersionRequestSchema.safeParse({ rowVersion: 1 }).success).toBe(false);
    expect(
      UpdateAgreementVersionRequestSchema.safeParse({ rowVersion: 1, renewalNoticeDays: 90 })
        .success,
    ).toBe(true);
  });

  it('defaults the online recruitment rule of a territory right to allowed (FMS-03)', () => {
    const parsed = GrantTerritoryRightRequestSchema.parse({
      territoryId: TERRITORY,
      exclusivity: 'exclusive',
    });
    expect(parsed.onlineRecruitmentRule).toBe('allowed');
    expect(
      GrantTerritoryRightRequestSchema.safeParse({ territoryId: TERRITORY, exclusivity: 'sole' })
        .success,
    ).toBe(false);
  });

  it('takes an approval reason as a code, never free text', () => {
    expect(
      ApproveAgreementVersionRequestSchema.safeParse({ ...APPROVAL, reasonCode: 'terms_checked' })
        .success,
    ).toBe(true);
    expect(
      ApproveAgreementVersionRequestSchema.safeParse({
        ...APPROVAL,
        reasonCode: 'Looks fine to me',
      }).success,
    ).toBe(false);
  });

  it('binds an approval to the reviewed row version and signed document', () => {
    expect(
      ApproveAgreementVersionRequestSchema.safeParse({ reasonCode: 'terms_checked' }).success,
    ).toBe(false);
  });
});
