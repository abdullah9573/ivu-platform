/**
 * The preview backend of the applicant journey (task 40). Like the rest of the mock server it
 * applies the rules the real API must apply (tasks 2, 6, 24, 26, 27): who may act, what is missing
 * at submission, the malware scan, the enrolment gates and the next status. Screens decide none of
 * them. Never part of a production build (`scripts/check-no-mocks.mjs`).
 */
import type * as ap from '@/features/applicant/contracts';
import { DOCUMENT_TYPES } from '@/features/applicant/contracts';
import { ApiError, FRIENDLY, type ProblemField } from '@/lib/errors';
import { CATALOG_IDS, catalogEntries, INTAKE_IDS } from './catalog-data';

const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const copy = <T>(v: T, ms?: number) => delay(structuredClone(v), ms);

/** How long the preview malware scan takes before a document is clean or rejected. */
let scanMs = 900;
/** Tests shorten the preview scan so a loaded machine does not make them slow. */
export const setScanDelay = (ms: number) => {
  scanMs = ms;
};
/** The largest document the preview accepts (the purpose's limit is the server's, task 6). */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/** Preview policy: a country that is not approved for launch (REG-01). Clearly a mock choice. */
const BLOCKED_COUNTRIES = new Set(['QA', 'ZZ']);
/**
 * Preview policy: programmes with no approved authorization in the applicant's country. `SC-PYDA`
 * still shows as open in the preview catalog, as a catalog page cached before the authorization
 * lapsed would (catalog-data.ts, `CATALOG_IDS.lapsed`).
 */
const UNAUTHORIZED_PROGRAMMES = new Set(['CERT-AAI', 'SC-PYDA']);
/** Preview policy: an intake handled by a franchise that may not recruit now (HEF-01, task 15). */
const SUSPENDED_FRANCHISE_INTAKES = new Set<string>([INTAKE_IDS.mscDs]);

/** The preview clock. Tests pin it (tests rule: inject a clock); the preview uses the real time. */
let clock: () => Date = () => new Date();
/** Sets the preview clock; tests call it so ages and dates never depend on the day they run. */
export const setApplicantClock = (next: () => Date) => {
  clock = next;
};
const nowIso = () => clock().toISOString();

const NOTICE: ap.ConsentNotice = {
  noticeVersionId: 'notice-admissions-v3',
  title: 'How we use your application information',
  paragraphs: [
    'We use your answers and documents only to decide on this application and, if you join, to create your student record.',
    'An AI may summarise your documents for the officer. A person checks every document and makes every decision.',
    'We keep your application for the time our retention policy sets, then delete it. You can ask for a copy or a correction at any time.',
  ],
};

interface Store {
  registered: Set<string>;
  applications: Map<string, { owner: string; app: ap.Application }>;
  offers: Map<string, { owner: string; offer: ap.Offer; replies: Map<string, ap.Offer> }>;
  keys: Map<string, unknown>;
}

const blankAnswers = (): ap.FormAnswers => ({
  countryOfResidence: '',
  birthDate: '',
  highestQualification: '',
  alternativeVerification: null,
});

const seed = (): Store => {
  const offerApp: ap.Application = {
    id: 'a-3f9a2c',
    applicationNumber: 'APP-3F9A2C',
    catalogEntryId: CATALOG_IDS.bscCs,
    programmeId: 'BSC-CS',
    programmeTitle: 'BSc Computer Science',
    intakeId: INTAKE_IDS.bscCs,
    intakeLabel: 'Spring 2027',
    status: 'offer_made',
    formAnswers: {
      countryOfResidence: 'AE',
      birthDate: '2004-05-06',
      highestQualification: 'Secondary school certificate',
      alternativeVerification: null,
    },
    documents: [
      {
        id: 'd-1',
        kind: 'transcript',
        fileName: 'example-transcript.pdf',
        contentType: 'application/pdf',
        sizeBytes: 182_000,
        status: 'available',
        scanStatus: 'clean',
        rejectionReason: null,
      },
    ],
    consent: { noticeVersionId: NOTICE.noticeVersionId, givenAt: '2026-11-02T09:00:00Z' },
    rowVersion: 4,
    submittedAt: '2026-11-02T09:05:00Z',
    history: [
      { status: 'submitted', at: '2026-11-02T09:05:00Z' },
      { status: 'under_review', at: '2026-11-04T10:00:00Z' },
      { status: 'offer_made', at: '2026-12-10T12:00:00Z' },
    ],
    decision: null,
    appeal: null,
    allowedActions: [],
  };
  const rejectedApp: ap.Application = {
    ...structuredClone(offerApp),
    id: 'a-7k2m94',
    applicationNumber: 'APP-7K2M94',
    catalogEntryId: CATALOG_IDS.mscDs,
    programmeId: 'MSC-DS',
    programmeTitle: 'MSc Data Science',
    intakeId: INTAKE_IDS.mscDs,
    status: 'rejected',
    history: [
      { status: 'submitted', at: '2026-10-20T08:00:00Z' },
      { status: 'under_review', at: '2026-10-22T08:00:00Z' },
      { status: 'rejected', at: '2026-12-01T15:00:00Z' },
    ],
    decision: {
      reasonCode: 'entry_requirements_not_met',
      reason: 'Your documents do not show a bachelor degree, which this programme needs for entry.',
    },
  };
  const appealedApp: ap.Application = {
    ...structuredClone(rejectedApp),
    id: 'a-9q4w2e',
    applicationNumber: 'APP-9Q4W2E',
    catalogEntryId: CATALOG_IDS.certAi,
    programmeId: 'CERT-AAI',
    programmeTitle: 'Certificate in Applied AI',
    intakeId: INTAKE_IDS.certAi,
    history: [
      { status: 'submitted', at: '2026-09-01T08:00:00Z' },
      { status: 'rejected', at: '2026-09-20T08:00:00Z' },
      { status: 'appeal_submitted', at: '2026-09-25T08:00:00Z' },
      { status: 'appeal_decided', at: '2026-10-10T08:00:00Z' },
    ],
    decision: {
      reasonCode: 'intake_full',
      reason: 'Every place in this intake was taken before your application was complete.',
    },
    appeal: {
      id: 'ap-a-9q4w2e',
      status: 'rejected',
      submittedAt: '2026-09-25T08:00:00Z',
      outcomeReason: 'The intake was full on the date your application was complete.',
    },
  };
  const offer: ap.Offer = {
    id: 'o-3f9a2c',
    applicationId: offerApp.id,
    applicationNumber: 'APP-3F9A2C',
    programmeTitle: offerApp.programmeTitle,
    intakeLabel: offerApp.intakeLabel,
    kind: 'conditional',
    status: 'issued',
    expiresAt: '2027-01-15T17:00:00Z',
    conditions: [
      {
        code: 'final_certificate',
        description: 'Send your final school certificate before your first class.',
        status: 'pending',
      },
    ],
    allowedActions: [],
  };
  return {
    registered: new Set(['p-applicant', 'p-student']),
    applications: new Map([
      [offerApp.id, { owner: 'p-applicant', app: offerApp }],
      [rejectedApp.id, { owner: 'p-applicant', app: rejectedApp }],
      [appealedApp.id, { owner: 'p-applicant', app: appealedApp }],
    ]),
    offers: new Map([[offer.id, { owner: 'p-applicant', offer, replies: new Map() }]]),
    keys: new Map(),
  };
};

let store = seed();
/** Tests call this so one test's changes do not leak into the next. */
export const resetApplicantStore = () => {
  store = seed();
};

/**
 * The signed-in preview person. The real API reads the person from the token; the preview reads
 * the mock-only session, which holds no token and no answers.
 */
function caller(): string {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem('ivu-session') ?? 'null') as {
      me?: { personId?: string };
    } | null;
    const id = stored?.me?.personId;
    if (id) return id;
  } catch {
    /* signed out */
  }
  throw new ApiError(401, FRIENDLY[401] ?? 'Sign in again.');
}

/** Every applicant call needs a registered person: the preview stand-in for task 2's account. */
function registeredCaller(): string {
  const id = caller();
  if (!store.registered.has(id))
    throw new ApiError(
      403,
      'Tell us your name to finish creating your account.',
      'identity.registration_required',
    );
  return id;
}

const notFound = () => new ApiError(404, 'We could not find this application.', 'not_found');
const unprocessable = (code: string, fields: ProblemField[] = []) =>
  new ApiError(422, FRIENDLY[422] ?? 'Check your answers.', code, fields);

/** The applicant's own application, or 404: another person's application never shows (task 24). */
function own(id: string): ap.Application {
  const hit = store.applications.get(id);
  if (!hit || hit.owner !== registeredCaller()) throw notFound();
  return hit.app;
}

function draft(id: string): ap.Application {
  const app = own(id);
  if (app.status !== 'draft')
    throw new ApiError(409, FRIENDLY[409] ?? 'This changed.', 'admissions.not_a_draft');
  return app;
}

/** The commands the applicant may run now: the server decides, the screen only shows them. */
function view(app: ap.Application): ap.Application {
  const actions: ap.ApplicationAction[] = [];
  if (app.status === 'draft') actions.push('edit', 'submit');
  const offer = [...store.offers.values()].find((o) => o.offer.applicationId === app.id);
  if (app.status === 'offer_made' && offer?.offer.status === 'issued')
    actions.push('reply_to_offer');
  if (app.status === 'rejected' && !app.appeal) actions.push('appeal');
  return structuredClone({ ...app, allowedActions: actions });
}

function offerView(offer: ap.Offer): ap.Offer {
  return structuredClone({
    ...offer,
    allowedActions: offer.status === 'issued' ? (['accept', 'decline'] as const).slice() : [],
  });
}

/** Repeats the first answer for a key already used (CMS-FIN-02, task 27 idempotent acceptance). */
async function once<T>(key: string, run: () => T): Promise<T> {
  const seen = store.keys.get(key);
  if (seen !== undefined) return copy(seen as T);
  const result = run();
  store.keys.set(key, structuredClone(result));
  return copy(result);
}

const NAME = /^(?:[^\p{Cc}\p{Cf}]|[\u200C\u200D])+$/u;

function age(birthDate: string, today: Date): number {
  const [y = 0, m = 1, d = 1] = birthDate.split('-').map(Number);
  let years = today.getUTCFullYear() - y;
  if (today.getUTCMonth() + 1 < m || (today.getUTCMonth() + 1 === m && today.getUTCDate() < d))
    years -= 1;
  return years;
}

function missing(app: ap.Application): ProblemField[] {
  const f = app.formAnswers;
  const out: ProblemField[] = [];
  if (!f.countryOfResidence) out.push({ path: 'formAnswers.countryOfResidence', code: 'required' });
  if (!f.birthDate) out.push({ path: 'formAnswers.birthDate', code: 'required' });
  if (!f.highestQualification.trim())
    out.push({ path: 'formAnswers.highestQualification', code: 'required' });
  const live = app.documents.filter((d) => d.status !== 'rejected');
  if (live.some((d) => d.status === 'awaiting_upload'))
    out.push({ path: 'documents', code: 'upload_unfinished' });
  else if (live.some((d) => d.scanStatus === 'pending'))
    out.push({ path: 'documents', code: 'scan_pending' });
  else if (!f.alternativeVerification && !live.some((d) => d.status === 'available'))
    out.push({ path: 'documents', code: 'required' });
  if (!app.consent) out.push({ path: 'consent', code: 'required' });
  return out;
}

/** The applicant part of the mock API; `server.ts` spreads it into `mockApi`. */
export const applicantMock = {
  register: async (body: ap.RegisterPersonRequest): Promise<ap.RegisteredPerson> => {
    await delay(null);
    const id = caller();
    const keys = Object.keys(body);
    // Strict body, as the task 2 contract: an email or any other field is refused (IDN-3).
    if (keys.some((k) => k !== 'givenName' && k !== 'familyName'))
      throw new ApiError(400, FRIENDLY[400] ?? 'Check your answers.', 'validation_failed', [
        { path: '', code: 'unrecognized_keys' },
      ]);
    const fields: ProblemField[] = [];
    for (const k of ['givenName', 'familyName'] as const) {
      const v = body[k] ?? '';
      if (v.length < 1 || v.length > 100 || !NAME.test(v))
        fields.push({ path: k, code: v.length > 100 ? 'too_big' : 'invalid_string' });
    }
    if (fields.length)
      throw new ApiError(400, FRIENDLY[400] ?? 'Check your answers.', 'validation_failed', fields);
    store.registered.add(id);
    return {
      personId: `00000000-0000-4000-8000-${id
        .replace(/[^a-z0-9]/g, '')
        .padEnd(12, '0')
        .slice(0, 12)}`,
    };
  },
  myApplications: async (): Promise<ap.Application[]> => {
    await delay(null);
    const me = registeredCaller();
    return [...store.applications.values()].filter((a) => a.owner === me).map((a) => view(a.app));
  },
  myApplication: async (id: string) => {
    await delay(null);
    return view(own(id));
  },
  startDraft: (catalogEntryId: string, key: string) =>
    once(key, () => {
      const me = registeredCaller();
      // The entry must be one the catalog publishes; the intake comes from it. Whether its gate
      // allows the sale is checked at submission, as the real API does.
      const entry = catalogEntries.find((e) => e.id === catalogEntryId);
      if (!entry) throw unprocessable('admissions.intake_closed');
      const intakeId = entry.intake.intakeId;
      // One draft per intake: a second start returns the same draft (task 24).
      const existing = [...store.applications.values()].find(
        (a) => a.owner === me && a.app.intakeId === intakeId && a.app.status === 'draft',
      );
      if (existing) return view(existing.app);
      // One application per intake: only a withdrawn one frees it; after a decline the applicant
      // applies again for a later intake (owner decision 2026-12-22).
      const live = [...store.applications.values()].find(
        (a) =>
          a.owner === me &&
          a.app.intakeId === intakeId &&
          a.app.status !== 'draft' &&
          a.app.status !== 'withdrawn',
      );
      if (live)
        throw new ApiError(409, FRIENDLY[409] ?? 'This changed.', 'admissions.application_exists');
      const app: ap.Application = {
        id: `a-draft-${store.applications.size + 1}`,
        applicationNumber: null,
        catalogEntryId: entry.id,
        programmeId: entry.program.code,
        programmeTitle: entry.title,
        intakeId,
        intakeLabel: entry.intake.sessionName,
        status: 'draft',
        formAnswers: blankAnswers(),
        documents: [],
        consent: null,
        rowVersion: 1,
        submittedAt: null,
        history: [],
        decision: null,
        appeal: null,
        allowedActions: [],
      };
      store.applications.set(app.id, { owner: me, app });
      return view(app);
    }),
  saveDraft: async (id: string, body: ap.SaveDraftRequest) => {
    await delay(null);
    const app = draft(id);
    if (body.rowVersion !== app.rowVersion)
      throw new ApiError(409, FRIENDLY[409] ?? 'This changed.', 'conflict');
    const f = body.formAnswers;
    const fields: ProblemField[] = [];
    if (f.birthDate && !/^\d{4}-\d{2}-\d{2}$/.test(f.birthDate))
      fields.push({ path: 'formAnswers.birthDate', code: 'invalid_date' });
    if (f.highestQualification.length > 200)
      fields.push({ path: 'formAnswers.highestQualification', code: 'too_big' });
    if (fields.length) throw unprocessable('validation_failed', fields);
    app.formAnswers = structuredClone(f);
    app.rowVersion += 1;
    return view(app);
  },
  startDocumentUpload: (id: string, body: ap.StartDocumentUploadRequest, key: string) =>
    once(key, (): ap.DocumentUpload => {
      const app = draft(id);
      // Academic evidence only: identity documents wait for a sensitive purpose (task 6 (e)).
      if (body.kind === 'id')
        throw new ApiError(403, FRIENDLY[403] ?? 'Not allowed.', 'files.purpose_not_allowed');
      if (!(DOCUMENT_TYPES as readonly string[]).includes(body.contentType))
        throw new ApiError(415, 'Upload a PDF, PNG or JPEG file.', 'files.type_not_allowed');
      if (body.sizeBytes > MAX_DOCUMENT_BYTES)
        throw new ApiError(413, FRIENDLY[413] ?? 'Too large.', 'files.too_large');
      if (!/^[0-9a-f]{64}$/.test(body.sha256))
        throw unprocessable('validation_failed', [{ path: 'sha256', code: 'invalid_string' }]);
      const document: ap.ApplicationDocument = {
        id: `d-${app.id}-${app.documents.length + 1}`,
        kind: body.kind,
        fileName: body.fileName.slice(0, 200),
        contentType: body.contentType,
        sizeBytes: body.sizeBytes,
        status: 'awaiting_upload',
        scanStatus: 'pending',
        rejectionReason: null,
      };
      app.documents.push(document);
      return {
        document,
        upload: {
          method: 'POST',
          url: 'https://files.example.com/preview-bucket',
          fields: { key: 'server-chosen', policy: 'preview' },
          expiresAt: '2027-01-01T00:05:00Z',
        },
      };
    }),
  // The preview has no storage: the bytes stay in the browser.
  sendToStorage: async (upload: ap.PresignedUpload, file: Blob) => {
    void upload;
    void file;
    await delay(null, 60);
  },
  completeDocumentUpload: (id: string, documentId: string, key: string) =>
    once(key, () => {
      const app = draft(id);
      const doc = app.documents.find((d) => d.id === documentId);
      if (!doc) throw notFound();
      doc.status = 'uploaded';
      // The preview scanner flags the EICAR test name, as the local fake of task 6 flags its bytes.
      setTimeout(() => {
        if (/eicar/i.test(doc.fileName)) {
          Object.assign(doc, {
            status: 'rejected',
            scanStatus: 'infected',
            rejectionReason: 'infected',
          });
        } else {
          Object.assign(doc, { status: 'available', scanStatus: 'clean' });
        }
      }, scanMs);
      return structuredClone(doc);
    }),
  removeDocument: async (id: string, documentId: string) => {
    await delay(null);
    const app = draft(id);
    app.documents = app.documents.filter((d) => d.id !== documentId);
    return view(app);
  },
  consentNotice: async (id: string) => {
    await delay(null);
    own(id);
    return structuredClone(NOTICE);
  },
  giveConsent: (id: string, noticeVersionId: string, key: string) =>
    once(key, () => {
      const app = draft(id);
      if (noticeVersionId !== NOTICE.noticeVersionId)
        throw unprocessable('privacy.notice_outdated');
      app.consent = { noticeVersionId, givenAt: nowIso() };
      return view(app);
    }),
  submitApplication: (id: string, key: string) =>
    once(key, () => {
      const app = draft(id);
      const gaps = missing(app);
      if (gaps.length) throw unprocessable('admissions.application_incomplete', gaps);
      // Task 24: applicants under 18 are refused with a clear message (owner decision, Q-18).
      if (age(app.formAnswers.birthDate, clock()) < 18)
        throw unprocessable('admissions.applicant_under_18');
      // The enrolment gates (REG-01, REG-02, HEF-01): the server says why, the screen shows it.
      if (BLOCKED_COUNTRIES.has(app.formAnswers.countryOfResidence))
        throw unprocessable('admissions.country_not_approved');
      if (UNAUTHORIZED_PROGRAMMES.has(app.programmeId))
        throw unprocessable('admissions.program_not_authorized');
      if (SUSPENDED_FRANCHISE_INTAKES.has(app.intakeId))
        throw unprocessable('admissions.franchise_not_active');
      const at = nowIso();
      app.status = 'submitted';
      app.submittedAt = at;
      app.applicationNumber = `APP-${key
        .replace(/[^a-z0-9]/gi, '')
        .slice(0, 6)
        .toUpperCase()
        .padEnd(6, '0')}`;
      app.history.push({ status: 'submitted', at });
      app.rowVersion += 1;
      return view(app);
    }),
  offer: async (applicationId: string) => {
    await delay(null);
    const app = own(applicationId);
    const hit = [...store.offers.values()].find((o) => o.offer.applicationId === app.id);
    if (!hit) throw notFound();
    return offerView(hit.offer);
  },
  replyToOffer: async (
    _applicationId: string,
    offerId: string,
    reply: 'accept' | 'decline',
    key: string,
  ) => {
    await delay(null, 150);
    const hit = store.offers.get(offerId);
    if (!hit || hit.owner !== registeredCaller()) throw notFound();
    // A second reply with the same key returns the first result (task 27).
    const replayed = hit.replies.get(key);
    if (replayed) return structuredClone(replayed);
    if (hit.offer.status !== 'issued')
      throw new ApiError(409, FRIENDLY[409] ?? 'This changed.', 'admissions.offer_not_open');
    hit.offer.status = reply === 'accept' ? 'accepted' : 'declined';
    const app = store.applications.get(hit.offer.applicationId)?.app;
    if (app) {
      // A declined offer ends the application for good (owner decision 2026-12-22).
      app.status = reply === 'accept' ? 'accepted' : 'declined';
      app.history.push({ status: app.status, at: nowIso() });
    }
    const result = offerView(hit.offer);
    hit.replies.set(key, result);
    return structuredClone(result);
  },
  appealDecision: (applicationId: string, body: ap.AppealRequest, key: string) =>
    once(key, () => {
      const app = own(applicationId);
      if (app.status !== 'rejected' || app.appeal)
        throw new ApiError(409, FRIENDLY[409] ?? 'This changed.', 'admissions.appeal_not_open');
      const grounds = body.grounds.trim();
      if (grounds.length < 20 || grounds.length > 4000)
        throw unprocessable('validation_failed', [
          { path: 'grounds', code: grounds.length < 20 ? 'too_small' : 'too_big' },
        ]);
      const at = nowIso();
      app.appeal = {
        id: `ap-${app.id}`,
        status: 'submitted',
        submittedAt: at,
        outcomeReason: null,
      };
      app.history.push({ status: 'appeal_submitted', at });
      return view(app);
    }),
};
