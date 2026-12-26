import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureApiAuth, liveApi } from './api';

const APP = '01a2afbf-b3dd-7a2b-8d50-26938178f9aa';
const FILE = '01a2afca-cb7e-7472-b1db-2331ce678f3e';
const UPLOAD = 'http://localhost:4566/ivu-local-files';
const NOTICE = '01a2af00-0000-7000-8000-00000000000a';

/** A contract-shaped draft (only what the mapping reads). */
const application = {
  id: APP,
  applicationNumber: null,
  catalogEntryId: '01a2af0d-412f-7158-8ea8-eca5a2cce10e',
  intakeId: '01a2af0d-0000-7000-8000-000000000001',
  programVersionId: '01a2af0d-0000-7000-8000-000000000002',
  status: 'draft',
  formAnswers: null,
  privacyNoticeVersionId: null,
  privacyNoticeAcceptedAt: null,
  documents: [],
  history: [],
  allowedActions: [],
  rowVersion: 3,
  submittedAt: null,
  createdAt: '2026-12-26T05:00:00.000Z',
  updatedAt: '2026-12-26T05:00:00.000Z',
};

/** Answers each call by its path, and records what was sent. */
function stubFetch() {
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith(UPLOAD)) return new Response(null, { status: 204 });
    if (u.endsWith('/v1/me/files'))
      return Response.json(
        {
          file: { id: FILE },
          upload: {
            method: 'POST',
            url: UPLOAD,
            fields: { key: 'k' },
            expiresAt: '2027-01-01T00:00:00Z',
          },
        },
        { status: 201 },
      );
    if (u.endsWith(`/v1/me/files/${FILE}/complete`)) return Response.json({ id: FILE });
    if (u.endsWith(`/v1/me/applications/${APP}/privacy-notice`) && init?.method === undefined)
      return Response.json({
        noticeVersionId: NOTICE,
        title: 'Example notice',
        versionNo: 2,
        locale: 'en',
        effectiveFrom: '2027-01-01',
        fileId: null,
      });
    if (u.endsWith(`/v1/public/privacy-notices/${NOTICE}`))
      return Response.json({
        noticeVersionId: NOTICE,
        title: 'Example notice',
        versionNo: 2,
        locale: 'en',
        effectiveFrom: '2027-01-01',
        text: 'Example text, fake.',
      });
    if (u.includes('/v1/public/catalog/')) return new Response(null, { status: 404 });
    void init;
    return Response.json(application);
  });
  vi.stubGlobal('fetch', fetchMock);
  configureApiAuth({
    accessToken: async () => 'FAKE-ACCESS-1',
    onStepUp: () => undefined,
    onSignedOut: () => undefined,
  });
  return fetchMock;
}

const call = (mock: ReturnType<typeof stubFetch>, end: string) =>
  mock.mock.calls.find(([url]) => String(url).endsWith(end))?.[1];

describe('the applicant draft on the real routes (task 6 and task 24)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('uploads its own file, completes it with no body, then attaches it by id', async () => {
    vi.stubEnv('NEXT_PUBLIC_FILES_UPLOAD_URL', UPLOAD);
    const mock = stubFetch();
    const file = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    await liveApi.attachDocument(
      APP,
      { kind: 'transcript', file, contentType: 'application/pdf', sha256: 'a'.repeat(64) },
      'k1',
    );
    expect(JSON.parse(String(call(mock, '/v1/me/files')?.body))).toEqual({
      purpose: 'admissions.evidence',
      contentType: 'application/pdf',
      sizeBytes: file.size,
      sha256: 'a'.repeat(64),
    });
    const complete = call(mock, `/v1/me/files/${FILE}/complete`);
    expect(complete?.body).toBeUndefined();
    // The API refuses a JSON content type with an empty body (400).
    expect(new Headers(complete?.headers).get('Content-Type')).toBeNull();
    expect(JSON.parse(String(call(mock, `/v1/me/applications/${APP}/documents`)?.body))).toEqual({
      kind: 'transcript',
      fileId: FILE,
    });
    // Each write has its own key; the storage POST carries no token (the signed policy only).
    const keys = [
      '/v1/me/files',
      `/v1/me/files/${FILE}/complete`,
      `/v1/me/applications/${APP}/documents`,
    ].map((end) => new Headers(call(mock, end)?.headers).get('Idempotency-Key'));
    expect(new Set(keys).size).toBe(3);
    const storage = mock.mock.calls.find(([url]) => String(url).startsWith(UPLOAD))?.[1];
    expect(new Headers(storage?.headers).get('Authorization')).toBeNull();
    expect(storage?.credentials).toBe('omit');
  });

  it('refuses an identity document before any request (task 6 (e))', async () => {
    const mock = stubFetch();
    const file = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    await expect(
      liveApi.attachDocument(
        APP,
        { kind: 'id', file, contentType: 'application/pdf', sha256: 'a'.repeat(64) },
        'k4',
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mock).not.toHaveBeenCalled();
  });

  it('accepts the privacy notice with the version read and the row version', async () => {
    const mock = stubFetch();
    await liveApi.giveConsent(APP, '01a2af00-0000-7000-8000-00000000000a', 3, 'k2');
    expect(
      JSON.parse(String(call(mock, `/v1/me/applications/${APP}/privacy-notice`)?.body)),
    ).toEqual({
      noticeVersionId: '01a2af00-0000-7000-8000-00000000000a',
      rowVersion: 3,
    });
  });

  it('reads the full text of the notice version it asks the applicant to accept', async () => {
    stubFetch();
    expect(await liveApi.consentNotice(APP)).toEqual({
      noticeVersionId: NOTICE,
      title: 'Example notice',
      versionNo: 2,
      text: 'Example text, fake.',
    });
  });

  it('fails the whole notice when its published text cannot be read', async () => {
    const mock = stubFetch();
    mock.mockImplementation(async (url: RequestInfo | URL) =>
      String(url).includes('/v1/public/privacy-notices/')
        ? new Response(null, { status: 404 })
        : Response.json({
            noticeVersionId: NOTICE,
            title: 'Example notice',
            versionNo: 2,
            locale: 'en',
            effectiveFrom: '2027-01-01',
            fileId: null,
          }),
    );
    await expect(liveApi.consentNotice(APP)).rejects.toMatchObject({ status: 404 });
  });

  it('removes a document with DELETE', async () => {
    const mock = stubFetch();
    await liveApi.removeDocument(APP, FILE, 'k3');
    expect(call(mock, `/v1/me/applications/${APP}/documents/${FILE}`)?.method).toBe('DELETE');
  });
});
