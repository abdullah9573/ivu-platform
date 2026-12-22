import {
  catalogSearchWords,
  CreateCatalogEntryRequestSchema,
  CreateAcademicSessionRequestSchema,
  PublicCatalogQuerySchema,
  SetSessionDateRequestSchema,
  splitCatalogList,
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

describe('public catalog filters (task 22b, API-4)', () => {
  const parse = (query: Record<string, string>) => PublicCatalogQuerySchema.safeParse(query);

  it('takes only allow-listed levels and delivery modes, comma-separated', () => {
    expect(parse({ level: 'ug,pg', mode: 'online,support_centre' }).success).toBe(true);
    for (const level of ['', 'ug,', 'phd', 'ug;pg', "ug' OR 1=1", 'UG', 'ug,pg,ce,micro,ug']) {
      expect(parse({ level }).success).toBe(false);
    }
    for (const mode of ['campus', 'online hybrid', 'online,,hybrid']) {
      expect(parse({ mode }).success).toBe(false);
    }
  });

  it('takes at most 20 subject codes in the code format', () => {
    const codes = Array.from({ length: 20 }, (_, index) => `subject_${index}`);
    expect(parse({ subject: codes.join(',') }).success).toBe(true);
    expect(parse({ subject: [...codes, 'one_more'].join(',') }).success).toBe(false);
    for (const subject of ['Computing', 'a-b', '1abc', 'x'.repeat(41)]) {
      expect(parse({ subject }).success).toBe(false);
    }
  });

  it('takes a text search of words only, at most 100 characters', () => {
    expect(parse({ q: "computer science & children's ed." }).success).toBe(true);
    expect(parse({ q: 'Informatique générale' }).success).toBe(true);
    for (const q of ['', ' computer', 'comp:*', 'a | b', 'x!', '<script>', 'a'.repeat(101)]) {
      expect(parse({ q }).success).toBe(false);
    }
  });

  it('splits lists without repeats and search text into lower-case words', () => {
    expect(splitCatalogList('ug,pg,ug')).toEqual(['ug', 'pg']);
    expect(splitCatalogList(undefined)).toBeUndefined();
    expect(catalogSearchWords("Children's  Data-Science, AI")).toEqual([
      'children',
      's',
      'data',
      'science',
      'ai',
    ]);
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
