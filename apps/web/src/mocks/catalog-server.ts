/**
 * The preview backend of the public catalog and the admissions enquiry (task 39). It applies the
 * rules of the task 22 routes as the real API does: keyset pages in entry id order, a page size
 * above 20 refused with 400 (never cut), the filters of task 22b (country, level, subject,
 * delivery mode and name words), the markets and subjects list, 404 for an unknown entry, and only
 * the summary fields in the list. Never part of a production build (`scripts/check-no-mocks.mjs`).
 */
import {
  catalogSearchWords,
  DEFAULT_PUBLIC_CATALOG_PAGE_SIZE,
  MAX_PUBLIC_CATALOG_PAGE_SIZE,
  type PublicCatalogEntry,
  type PublicCatalogEntryDetail,
  type PublicCatalogPage,
} from '@ivu/contracts';
import type { Api } from '@/lib/api';
import { ApiError, FRIENDLY, type ProblemField } from '@/lib/errors';
import { CATALOG_IDS, catalogEntries } from './catalog-data';

/**
 * The task 22b filters as the API applies them: values within a filter are OR-ed, the filters
 * AND-ed, and every search word must start a word of the programme name.
 */
function matches(e: PublicCatalogEntryDetail, query: Parameters<Api['publicCatalog']>[0] = {}) {
  if (query.country && e.countryCode !== query.country) return false;
  if (query.levels?.length && !query.levels.includes(e.program.level)) return false;
  if (query.subjects?.length && !query.subjects.includes(e.program.subject?.code ?? '')) {
    return false;
  }
  if (query.modes?.length && !query.modes.includes(e.deliveryMode)) return false;
  if (query.q) {
    const nameWords = catalogSearchWords(e.program.name);
    const words = catalogSearchWords(query.q);
    if (!words.length) return false;
    if (!words.every((w) => nameWords.some((n) => n.startsWith(w)))) return false;
  }
  return true;
}

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

const toCursor = (id: string) =>
  btoa(id).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromCursor = (cursor: string) => {
  try {
    return atob(cursor.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    throw new ApiError(400, FRIENDLY[400] ?? 'Check your answers.', 'validation_failed');
  }
};

/** The list shows the summary only: the detail fields stay on the programme page. */
function summary(e: PublicCatalogEntryDetail): PublicCatalogEntry {
  const { entryCriteria, outcomes, courses, deadlines, ...rest } = e;
  void entryCriteria;
  void outcomes;
  void courses;
  void deadlines;
  return structuredClone(rest);
}

/** Enquiries sent in this preview, by idempotency key: a retried click sends nothing twice. */
let enquiries = new Map<string, { reference: string }>();

/** Clears the sent enquiries between tests. */
export const resetCatalogMockStore = () => {
  enquiries = new Map();
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+[1-9][0-9]{6,14}$/;

/** The calls of the public catalog and the enquiry, as the mock server answers them. */
export const catalogMockApi: Pick<
  Api,
  'publicCatalog' | 'publicCatalogFilters' | 'publicCatalogEntry' | 'sendInquiry'
> = {
  publicCatalog: async (query = {}) => {
    await delay(null);
    const limit = query.limit ?? DEFAULT_PUBLIC_CATALOG_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PUBLIC_CATALOG_PAGE_SIZE)
      throw new ApiError(400, FRIENDLY[400] ?? 'Check your answers.', 'validation_failed');
    const after = query.cursor ? fromCursor(query.cursor) : undefined;
    const matching = catalogEntries
      .filter((e) => matches(e, query))
      .filter((e) => after === undefined || e.id > after)
      .sort((a, b) => a.id.localeCompare(b.id));
    const items = matching.slice(0, limit).map(summary);
    const last = items.at(-1);
    const page: PublicCatalogPage = {
      items,
      nextCursor: matching.length > limit && last ? toCursor(last.id) : null,
    };
    return page;
  },
  publicCatalogFilters: async () => {
    await delay(null);
    // Only markets and subjects with an entry the list shows (every preview entry is shown).
    const countries = [...new Set(catalogEntries.map((e) => e.countryCode))].sort();
    const subjects = new Map<string, { code: string; name: string }>();
    for (const e of catalogEntries) {
      if (e.program.subject) subjects.set(e.program.subject.code, { ...e.program.subject });
    }
    return {
      countries,
      subjects: [...subjects.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  },
  publicCatalogEntry: async (id) => {
    await delay(null);
    const hit = catalogEntries.find((e) => e.id === id);
    if (!hit) throw new ApiError(404, FRIENDLY[404] ?? 'We could not find this.');
    return structuredClone(hit);
  },
  // TODO(M1-33): match the `POST /v1/inquiries` contract once task 33 defines it.
  sendInquiry: async (body, key) => {
    await delay(null, 200);
    const done = enquiries.get(key);
    if (done) return { ...done };
    const fields: ProblemField[] = [];
    if (
      !UUID.test(body.catalogEntryId) ||
      !catalogEntries.some((e) => e.id === body.catalogEntryId)
    )
      fields.push({ path: 'catalogEntryId', code: 'invalid' });
    if (!body.givenName.trim() || body.givenName.length > 100)
      fields.push({ path: 'givenName', code: 'invalid' });
    if (!body.familyName.trim() || body.familyName.length > 100)
      fields.push({ path: 'familyName', code: 'invalid' });
    if (!EMAIL.test(body.email) || body.email.length > 320)
      fields.push({ path: 'email', code: 'invalid' });
    if (body.phone !== undefined && !PHONE.test(body.phone))
      fields.push({ path: 'phone', code: 'invalid' });
    if (body.message.length > 1000) fields.push({ path: 'message', code: 'too_big' });
    if (!body.consentGiven) fields.push({ path: 'consentGiven', code: 'invalid' });
    if (fields.length)
      throw new ApiError(400, FRIENDLY[400] ?? 'Check your answers.', 'validation_failed', fields);
    const receipt = {
      reference: `ENQ-${key
        .replace(/[^a-z0-9]/gi, '')
        .slice(0, 6)
        .toUpperCase()}`,
    };
    enquiries.set(key, receipt);
    return { ...receipt };
  },
};

export { CATALOG_IDS };
