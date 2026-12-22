import {
  CreateCatalogEntryRequestSchema,
  CreateAcademicSessionRequestSchema,
  PublicCatalogQuerySchema,
  SetSessionDateRequestSchema,
} from '../index.js';

// Catalog and academic structure contracts (Milestone 1 task 22; CMS-ADM-01,
// threat model API-1, API-4, API-7).

const INTAKE = '019b2a03-0000-7000-8000-000000000001';

describe('public catalog query (task 22, API-7)', () => {
  it('refuses a page size above the cap instead of cutting it', () => {
    expect(PublicCatalogQuerySchema.safeParse({ limit: '21' }).success).toBe(false);
    expect(PublicCatalogQuerySchema.parse({ limit: '20' }).limit).toBe(20);
    expect(PublicCatalogQuerySchema.parse({}).limit).toBe(10);
  });

  it('takes a country code and nothing that names a tenant', () => {
    expect(PublicCatalogQuerySchema.safeParse({ country: 'XA' }).success).toBe(true);
    expect(PublicCatalogQuerySchema.safeParse({ country: 'xa' }).success).toBe(false);
    expect(PublicCatalogQuerySchema.safeParse({ tenantId: INTAKE }).success).toBe(false);
  });
});

describe('catalog entry and structure bodies (task 22, API-1, API-4)', () => {
  const entry = {
    intakeId: INTAKE,
    countryCode: 'XA',
    deliveryMode: 'online',
    publishedFrom: '2027-01-01T00:00:00Z',
  };

  it('never takes the program version, the tenant or a status from the body', () => {
    expect(CreateCatalogEntryRequestSchema.safeParse(entry).success).toBe(true);
    for (const extra of [
      { programVersionId: INTAKE },
      { tenantId: INTAKE },
      { status: 'published' },
      // A tenant publishes no text of its own (Decisions 18, OPS-10).
      { titleOverride: 'Accredited degree' },
    ]) {
      expect(CreateCatalogEntryRequestSchema.safeParse({ ...entry, ...extra }).success).toBe(false);
    }
  });

  it('refuses a publication window that ends before it starts', () => {
    expect(
      CreateCatalogEntryRequestSchema.safeParse({ ...entry, publishedTo: '2026-01-01T00:00:00Z' })
        .success,
    ).toBe(false);
  });

  it('refuses a session that ends before it starts and a date without an offset', () => {
    expect(
      CreateAcademicSessionRequestSchema.safeParse({
        sessionType: 'term',
        code: 'T1',
        name: 'Example term',
        startsOn: '2027-09-01',
        endsOn: '2027-08-01',
        timezone: 'UTC',
      }).success,
    ).toBe(false);
    expect(SetSessionDateRequestSchema.safeParse({ at: '2027-09-01T00:00:00' }).success).toBe(
      false,
    );
  });
});
