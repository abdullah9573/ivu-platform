import {
  CreatePrivacyRequestRequestSchema,
  CreateSelfPrivacyRequestRequestSchema,
  ExportLinkSchema,
  PlaceLegalHoldRequestSchema,
  PrivacyExportPackageSchema,
  SelfPrivacyRequestSchema,
} from '../index.js';

// The privacy contracts (Milestone 1 task 46; threat model API-1, AUD-5):
// strict bodies that never name an actor, a status or a tenant; codes, not
// free text; a self answer without staff identifiers.

const ID = '019b2a00-0000-7000-8000-000000000001';
const OTHER = '019b2a00-0000-7000-8000-000000000002';

describe('privacy request contracts (Milestone 1 task 46)', () => {
  it('takes only a kind (and fields for a correction) from the subject (API-1)', () => {
    expect(CreateSelfPrivacyRequestRequestSchema.safeParse({ kind: 'access' }).success).toBe(true);
    expect(
      CreateSelfPrivacyRequestRequestSchema.safeParse({ kind: 'rectify', rectifyFields: ['email'] })
        .success,
    ).toBe(true);
    for (const body of [
      { kind: 'access', subjectPersonId: OTHER },
      { kind: 'erase', status: 'approved' },
      { kind: 'erase', tenantId: OTHER },
      { kind: 'rectify' },
      { kind: 'access', rectifyFields: ['email'] },
      { kind: 'rectify', rectifyFields: ['email', 'email'] },
      { kind: 'restrict' },
    ]) {
      expect(CreateSelfPrivacyRequestRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  it('never records a self-service request through the officer route', () => {
    const body = { subjectPersonId: ID, kind: 'erase', receivedVia: 'email' };
    expect(CreatePrivacyRequestRequestSchema.safeParse(body).success).toBe(true);
    expect(
      CreatePrivacyRequestRequestSchema.safeParse({ ...body, receivedVia: 'self_service' }).success,
    ).toBe(false);
    expect(
      CreatePrivacyRequestRequestSchema.safeParse({ ...body, requestedBy: OTHER }).success,
    ).toBe(false);
  });

  it('shows the subject no staff identifiers', () => {
    const shape = Object.keys(SelfPrivacyRequestSchema.shape);
    for (const staff of [
      'verifiedBy',
      'handledBy',
      'approvedBy',
      'intakeApprovedBy',
      'requestedBy',
    ]) {
      expect(shape).not.toContain(staff);
    }
  });

  it('accepts only an export link to the subject’s own route with a 32-byte token', () => {
    const token = 'A'.repeat(43);
    expect(
      ExportLinkSchema.safeParse({
        url: `/v1/me/privacy-requests/${ID}/export?token=${token}`,
        expiresAt: '2027-01-01T00:05:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      ExportLinkSchema.safeParse({
        url: `https://example.test/v1/me/privacy-requests/${ID}/export?token=${token}`,
        expiresAt: '2027-01-01T00:05:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('carries only plain values in an export item', () => {
    const pkg = {
      format: 'ivu.privacy-export.v1',
      generatedAt: '2027-01-01T00:00:00.000Z',
      subjectPersonId: ID,
      sections: [{ category: 'identity_profile', items: [{ givenName: 'Example' }] }],
      redactions: [],
    };
    expect(PrivacyExportPackageSchema.safeParse(pkg).success).toBe(true);
    expect(
      PrivacyExportPackageSchema.safeParse({
        ...pkg,
        sections: [{ category: 'identity_profile', items: [{ nested: { a: 1 } }] }],
      }).success,
    ).toBe(false);
  });

  it('takes a case reference code for a legal hold, never free text (AUD-5)', () => {
    const body = {
      scopeType: 'person',
      scopeId: ID,
      reasonCode: 'litigation',
      caseReference: 'EX-2027/001',
    };
    expect(PlaceLegalHoldRequestSchema.safeParse(body).success).toBe(true);
    expect(
      PlaceLegalHoldRequestSchema.safeParse({ ...body, caseReference: 'Example v. Person' })
        .success,
    ).toBe(false);
    expect(PlaceLegalHoldRequestSchema.safeParse({ ...body, placedBy: OTHER }).success).toBe(false);
  });
});
