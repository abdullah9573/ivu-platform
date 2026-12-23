import {
  CreateTenantRequestSchema,
  ListTenantsQuerySchema,
  MAX_PAGE_SIZE,
  MeResponseSchema,
  ProblemSchema,
  RejectTenantStatusChangeRequestSchema,
  ReviewSuspensionRequestSchema,
  TenantStatusChangeRequestSchema,
} from './index.js';

// The API contracts (Milestone 0 task 14; threat model API-1, API-4, API-7):
// strict request schemas, capped pages and the problem shape.

const HQ = '019b2a00-0000-7000-8000-000000000001';

describe('API contracts (API-4)', () => {
  it('refuses a key that is not in the schema, such as a scope or a status (API-1)', () => {
    const base = { type: 'region', parentId: HQ, name: 'Example Region', timezone: 'UTC' };

    expect(CreateTenantRequestSchema.safeParse(base).success).toBe(true);
    for (const extra of [{ tenantId: HQ }, { status: 'active' }, { scopeAll: true }]) {
      expect(CreateTenantRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });

  it('allows only regions and countries to be created in Milestone 0', () => {
    for (const type of ['franchise', 'master_franchise', 'centre', 'hq']) {
      expect(
        CreateTenantRequestSchema.safeParse({
          type,
          parentId: HQ,
          name: 'Example',
          timezone: 'UTC',
        }).success,
      ).toBe(false);
    }
  });

  it('refuses names with control characters', () => {
    expect(
      CreateTenantRequestSchema.safeParse({
        type: 'region',
        parentId: HQ,
        name: 'Example\nRegion',
        timezone: 'UTC',
      }).success,
    ).toBe(false);
  });

  it.each([
    ['a right-to-left override', '\u202E'],
    ['a left-to-right isolate', '\u2066'],
    ['a zero-width space', '\u200B'],
    ['a word joiner', '\u2060'],
    ['a soft hyphen', '\u00AD'],
    ['a byte order mark', '\uFEFF'],
  ])('refuses names with %s (task 14 review N2)', (_label, character) => {
    for (const field of ['name', 'legalName']) {
      expect(
        CreateTenantRequestSchema.safeParse({
          type: 'region',
          parentId: HQ,
          name: 'Example Region',
          timezone: 'UTC',
          [field]: `Example${character}Region`,
        }).success,
      ).toBe(false);
    }
  });

  it('accepts an Urdu name spelled with a zero-width non-joiner (review R2-N2)', () => {
    // An Urdu spelling of "example" with U+200C inside a word (fake data).
    const name = '\u0645\u062B\u0627\u0644\u200C\u06CC \u0631\u06CC\u062C\u0646';
    expect(
      CreateTenantRequestSchema.safeParse({
        type: 'region',
        parentId: HQ,
        name,
        timezone: 'UTC',
      }).success,
    ).toBe(true);
  });

  it('caps the page size and defaults it (API-7)', () => {
    expect(ListTenantsQuerySchema.parse({ parentId: HQ }).limit).toBe(50);
    expect(
      ListTenantsQuerySchema.safeParse({ parentId: HQ, limit: MAX_PAGE_SIZE + 1 }).success,
    ).toBe(false);
    expect(ListTenantsQuerySchema.safeParse({ parentId: HQ, offset: 10 }).success).toBe(false);
  });

  it('describes a problem with a fixed code and the correlation id only', () => {
    expect(
      ProblemSchema.safeParse({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        code: 'not_found',
        correlationId: '019b2a00-0000-7000-8000-0000000000aa',
      }).success,
    ).toBe(true);
    expect(
      ProblemSchema.safeParse({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        code: 'not_found',
        correlationId: 'x',
        detail: 'relation core.tenants',
      }).success,
    ).toBe(false);
  });

  it('keeps /v1/me free of personal data fields', () => {
    expect(Object.keys(MeResponseSchema.shape).sort()).toEqual([
      'access',
      'displayName',
      'memberships',
      'personId',
      'selfPermissions',
    ]);
  });
});

describe('Franchise lifecycle contracts (Milestone 1 task 15, FMS-08, API-1)', () => {
  it('accepts a target status with a reason code and refuses any server-owned field', () => {
    const base = { toStatus: 'suspended', reasonCode: 'compliance_breach' };

    expect(TenantStatusChangeRequestSchema.safeParse(base).success).toBe(true);
    for (const extra of [
      { tenantId: HQ },
      { fromStatus: 'active' },
      { approval: 'single' },
      { requestedBy: HQ },
    ]) {
      expect(TenantStatusChangeRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });

  it('requires a reason code and refuses free text in it', () => {
    expect(TenantStatusChangeRequestSchema.safeParse({ toStatus: 'active' }).success).toBe(false);
    expect(
      TenantStatusChangeRequestSchema.safeParse({ toStatus: 'active', reasonCode: 'Two words' })
        .success,
    ).toBe(false);
  });

  it('refuses an unknown status and control characters in the reason text', () => {
    expect(
      TenantStatusChangeRequestSchema.safeParse({ toStatus: 'paused', reasonCode: 'x' }).success,
    ).toBe(false);
    expect(
      TenantStatusChangeRequestSchema.safeParse({
        toStatus: 'suspended',
        reasonCode: 'audit_finding',
        reason: 'line one\nline two',
      }).success,
    ).toBe(false);
  });

  it('accepts only upheld or overturned as a suspension review outcome', () => {
    expect(
      ReviewSuspensionRequestSchema.safeParse({ outcome: 'upheld', reasonCode: 'confirmed' })
        .success,
    ).toBe(true);
    expect(
      ReviewSuspensionRequestSchema.safeParse({ outcome: 'reinstated', reasonCode: 'confirmed' })
        .success,
    ).toBe(false);
    expect(
      RejectTenantStatusChangeRequestSchema.safeParse({ reasonCode: 'withdrawn' }).success,
    ).toBe(true);
  });
});
