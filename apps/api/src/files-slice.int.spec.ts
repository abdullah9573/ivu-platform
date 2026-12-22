import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { AppModule } from './app.module.js';
import { TEST_ISSUER, TokenFactory } from './platform/auth/testing/token-factory.js';
import {
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from './platform/authz/testing/openfga-container.js';
import { checkCrossTenantIsolation } from './platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  joinTenant,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  staffContext,
  type SeededOperator,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients, databaseInfo } from './platform/db/testing/test-database.js';
import { valkeyApiInfo } from './platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  AuthzTupleSync,
  HQ_TENANT_ID,
  OpenFgaTupleStore,
  configureApiApp,
  createFastifyAdapter,
  loadCallerAccess,
  parseConfig,
  withTransactionContext,
  type DatabaseClients,
} from './platform/index.js';
import {
  EICAR_TEST_STRING,
  FileVerificationJob,
  LocalFakeMalwareScanner,
  S3ObjectStorage,
  fileObjectKey,
} from './modules/files/index.js';
import { startFloci, type StartedFloci } from './platform/aws/testing/floci-container.js';

// File uploads and malware scanning end to end (Milestone 1 task 6 "Done
// when"; data model 2.2 `files`; D3, D11; threat model API-1, API-2, TOP-1).
// The real application (AppModule with configureApiApp) against real
// PostgreSQL, OpenFGA, Valkey and the local AWS emulator (Floci); the
// verification job runs as app_worker with the local fake scanner:
//
// - an EICAR test file is never downloadable;
// - another tenant's file answers 404;
// - an oversized upload is refused (by the API and by S3's signed policy);
// - the client can never choose the S3 key or bucket;
// - a file whose bytes do not match its declared type is refused;
// - a pending or scan-errored file is not downloadable;
// - a clean file downloads as an attachment with its stored type.

const DB = 'scratch_files';
const WEB = 'http://localhost:3100';
const encode = (value: string) => new TextEncoder().encode(value);
const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

type Staff = { readonly personId: string; readonly subject: string };

describe('file uploads and malware scanning (Milestone 1 task 6 "Done when")', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let fga: StartedOpenFga;
  let floci: StartedFloci;
  let jwksServer: Server;
  let tokens: TokenFactory;
  let app: NestFastifyApplication;
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let storage: S3ObjectStorage;
  let verification: FileVerificationJob;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let adminA: Staff;
  let secondAdminA: Staff;
  let adminB: Staff;
  let hqAdmissionsOfficer: Staff;

  /** A staff token; the HQ staff administrator needs a security key (phishing-resistant). */
  function staffToken(person: Staff, securityKey = false) {
    const now = Math.floor(Date.now() / 1000);
    return tokens.person({
      claims: {
        sub: person.subject,
        azp: 'ivu-staff',
        sid: randomUUID(),
        acr: 'mfa',
        amr: ['pwd', securityKey ? 'hwk' : 'otp'],
        iat: now - 5,
        auth_time: now - 10,
        exp: now + 240,
      },
    });
  }

  async function call(method: 'GET' | 'POST', url: string, person: Staff, body?: unknown) {
    return app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${await staffToken(person)}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `files-${randomUUID()}` } : {}),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  }

  /** A franchise counsellor: core.file.upload and admissions.evidence (proposed catalog). */
  async function counsellor(tenantId: string): Promise<Staff> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('counsellor'));
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const membershipId = await joinTenant(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      api,
      keyStore,
      person,
      tenantId,
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode: 'counsellor',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  interface UploadResponse {
    file: { id: string; status: string; scanStatus: string; tenantId: string };
    upload: { method: string; url: string; fields: Record<string, string>; expiresAt: string };
  }

  /** Asks for an upload of `bytes` declared as `contentType`. */
  async function requestUpload(
    tenantId: string,
    person: Staff,
    bytes: Uint8Array,
    contentType = 'application/pdf',
    declared: { sizeBytes?: number; sha256?: string } = {},
  ) {
    return call('POST', `/v1/tenants/${tenantId}/files`, person, {
      purpose: 'admissions.evidence',
      contentType,
      sizeBytes: declared.sizeBytes ?? bytes.length,
      sha256: declared.sha256 ?? sha256Hex(bytes),
    });
  }

  /** Sends bytes to S3 with the presigned POST, as a browser would. */
  async function postToS3(upload: UploadResponse['upload'], bytes: Uint8Array) {
    const form = new FormData();
    for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
    form.append('file', new Blob([Buffer.from(bytes)]));
    return fetch(upload.url, { method: 'POST', body: form });
  }

  /** Runs the worker's verification job for one file, as the worker would. */
  async function verify(tenantId: string, fileId: string) {
    const handler = verification.handler();
    const row = await withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      (tx) => handler.load(tx, fileId),
    );
    if (row === null) throw new Error('file not visible to the worker');
    await handler.afterCommit!(row, { tenantId, sourceId: fileId, correlationId: randomUUID() });
  }

  /** Upload, S3 POST, completion and verification of `bytes`; returns the file id. */
  async function uploadAndCheck(
    tenantId: string,
    person: Staff,
    bytes: Uint8Array,
    contentType = 'application/pdf',
  ): Promise<string> {
    const created = await requestUpload(tenantId, person, bytes, contentType);
    expect(created.statusCode).toBe(201);
    const body = created.json<UploadResponse>();
    expect((await postToS3(body.upload, bytes)).status).toBe(204);
    const completed = await call(
      'POST',
      `/v1/tenants/${tenantId}/files/${body.file.id}/complete`,
      person,
    );
    expect(completed.statusCode).toBe(200);
    expect(completed.json<{ status: string }>().status).toBe('uploaded');
    await verify(tenantId, body.file.id);
    return body.file.id;
  }

  async function fileState(tenantId: string, fileId: string, person: Staff) {
    const response = await call('GET', `/v1/tenants/${tenantId}/files/${fileId}`, person);
    expect(response.statusCode).toBe(200);
    return response.json<{ status: string; scanStatus: string; rejectionReason: string | null }>();
  }

  beforeAll(async () => {
    [fga, floci] = await Promise.all([startOpenFga(), startFloci()]);
    const settings = await createTestStore(fga);
    tokens = await TokenFactory.create();
    jwksServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(tokens.jwks));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const jwksPort = (jwksServer.address() as AddressInfo).port;

    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    adminA = await counsellor(franchiseA);
    secondAdminA = await counsellor(franchiseA);
    adminB = await counsellor(franchiseB);
    // An HQ admissions officer (inherits down): reaches franchise A through
    // the tenant tree, not through a franchise membership.
    const officer = await registerFakePerson(api, keyStore, fakeEmail('admissions-officer'));
    const officerMembership = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, officerMembership, officer.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId: officerMembership,
      roleCode: 'admissions_officer',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    hqAdmissionsOfficer = officer;

    await new AuthzTupleSync({
      db: worker.writer,
      store: new OpenFgaTupleStore(settings.sync),
      alert: () => undefined,
    }).checkDrift();

    storage = new S3ObjectStorage({
      bucket: floci.bucket,
      region: floci.region,
      endpoint: floci.endpoint,
    });
    verification = new FileVerificationJob({
      db: worker.writer,
      storage,
      scanner: new LocalFakeMalwareScanner({ nodeEnv: 'test', storage }),
    });

    const info = databaseInfo();
    const valkey = valkeyApiInfo();
    const config = parseConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_ISSUER: TEST_ISSUER,
      AUTH_JWKS_URI: `http://127.0.0.1:${jwksPort}/realms/ivu/protocol/openid-connect/certs`,
      DATABASE_HOST: info.host,
      DATABASE_PORT: String(info.port),
      DATABASE_NAME: DB,
      DATABASE_SSL: 'off',
      DATABASE_API_PASSWORD: info.loginPassword,
      DATABASE_API_HQ_PASSWORD: info.loginPassword,
      OPENFGA_API_URL: settings.api.apiUrl,
      OPENFGA_STORE_ID: settings.api.storeId,
      OPENFGA_AUTHORIZATION_MODEL_ID: settings.api.authorizationModelId,
      OPENFGA_TOKEN_URL: settings.api.credentials.tokenUrl,
      OPENFGA_TOKEN_AUDIENCE: settings.api.credentials.audience,
      OPENFGA_API_CLIENT_ID: settings.api.credentials.clientId,
      OPENFGA_API_CLIENT_SECRET: settings.api.credentials.clientSecret,
      AUTHZ_CONTEXT_SIGNING_KEY: 'test-only-context-signing-key-of-32-chars',
      VALKEY_HOST: valkey.host,
      VALKEY_PORT: String(valkey.port),
      VALKEY_API_USERNAME: valkey.username,
      VALKEY_API_PASSWORD: valkey.password,
      CORS_ALLOWED_ORIGINS: WEB,
      AWS_ENDPOINT_URL: floci.endpoint,
      FILES_BUCKET: floci.bucket,
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config, { keyStore })],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      logger: false,
    });
    configureApiApp(app, { corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS ?? [] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    storage?.client.destroy();
    await Promise.all([api?.close(), worker?.close()]);
    await new Promise((resolve) => jwksServer?.close(resolve));
    await floci?.container.stop();
  });

  it('uploads, checks and downloads a clean file as an attachment with its stored type', async () => {
    const bytes = encode('%PDF-1.7\nexample due diligence document\n');
    const fileId = await uploadAndCheck(franchiseA, adminA, bytes);

    expect(await fileState(franchiseA, fileId, adminA)).toMatchObject({
      status: 'available',
      scanStatus: 'clean',
      rejectionReason: null,
    });
    // Until per-purpose object rules exist (tasks 19, 20, 24), only the
    // uploader reads and downloads; another counsellor of the same
    // tenant with core.file.read gets 404 (security review finding 1).
    for (const url of [
      `/v1/tenants/${franchiseA}/files/${fileId}`,
      `/v1/tenants/${franchiseA}/files/${fileId}/download`,
    ]) {
      expect((await call('GET', url, secondAdminA)).statusCode).toBe(404);
    }
    const response = await call(
      'GET',
      `/v1/tenants/${franchiseA}/files/${fileId}/download`,
      adminA,
    );
    expect(response.statusCode).toBe(200);
    const download = await fetch(response.json<{ url: string }>().url);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toBe(
      `attachment; filename="file-${fileId}.pdf"`,
    );
    expect(download.headers.get('content-type')).toBe('application/pdf');
    expect(download.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  });

  it('never makes an EICAR test file downloadable', async () => {
    const bytes = encode(`%PDF-1.4\n${EICAR_TEST_STRING}\n`);
    const fileId = await uploadAndCheck(franchiseA, adminA, bytes);

    expect(await fileState(franchiseA, fileId, adminA)).toMatchObject({
      status: 'rejected',
      scanStatus: 'infected',
      rejectionReason: 'infected',
    });
    const response = await call(
      'GET',
      `/v1/tenants/${franchiseA}/files/${fileId}/download`,
      adminA,
    );
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe('files.not_available');
    // Running the job again (a redelivered event) changes nothing.
    await verify(franchiseA, fileId);
    expect((await fileState(franchiseA, fileId, adminA)).scanStatus).toBe('infected');
  });

  it('refuses a file whose bytes do not match the declared type', async () => {
    const bytes = encode('<html><script>alert(1)</script></html>');
    const fileId = await uploadAndCheck(franchiseA, adminA, bytes);

    expect(await fileState(franchiseA, fileId, adminA)).toMatchObject({
      status: 'rejected',
      rejectionReason: 'type_mismatch',
    });
    expect(
      (await call('GET', `/v1/tenants/${franchiseA}/files/${fileId}/download`, adminA)).statusCode,
    ).toBe(409);
  });

  it('never downloads a pending file, before or after its upload is completed', async () => {
    const bytes = encode('%PDF-1.7\npending\n');
    const created = (await requestUpload(franchiseA, adminA, bytes)).json<UploadResponse>();
    const url = `/v1/tenants/${franchiseA}/files/${created.file.id}/download`;
    expect((await call('GET', url, adminA)).statusCode).toBe(409);

    await postToS3(created.upload, bytes);
    await call('POST', `/v1/tenants/${franchiseA}/files/${created.file.id}/complete`, adminA);
    expect(await fileState(franchiseA, created.file.id, adminA)).toMatchObject({
      status: 'uploaded',
      scanStatus: 'pending',
    });
    expect((await call('GET', url, adminA)).statusCode).toBe(409);
  });

  it('never downloads a scan-errored file (fail closed)', async () => {
    const bytes = encode('%PDF-1.7\nscan error\n');
    const created = (await requestUpload(franchiseA, adminA, bytes)).json<UploadResponse>();
    await postToS3(created.upload, bytes);
    await call('POST', `/v1/tenants/${franchiseA}/files/${created.file.id}/complete`, adminA);
    const failing = new FileVerificationJob({
      db: worker.writer,
      storage,
      scanner: {
        scanner: 'guardduty',
        scan: () => Promise.resolve({ status: 'error', code: 'guardduty.failed' }),
      },
    });
    const handler = failing.handler();
    const row = await withTransactionContext(
      worker.writer,
      { tenantIds: [franchiseA], personId: null, scopeAll: false },
      (tx) => handler.load(tx, created.file.id),
    );
    await handler.afterCommit!(row!, {
      tenantId: franchiseA,
      sourceId: created.file.id,
      correlationId: randomUUID(),
    });

    expect(await fileState(franchiseA, created.file.id, adminA)).toMatchObject({
      status: 'rejected',
      scanStatus: 'error',
      rejectionReason: 'scan_failed',
    });
    expect(
      (await call('GET', `/v1/tenants/${franchiseA}/files/${created.file.id}/download`, adminA))
        .statusCode,
    ).toBe(409);
  });

  it('refuses an oversized upload in the API and in the signed S3 policy', async () => {
    // Over the purpose's 10 MiB limit (inside the contract's 100 MiB).
    const tooLarge = await requestUpload(
      franchiseA,
      adminA,
      encode('%PDF-1.7'),
      'application/pdf',
      {
        sizeBytes: 10 * 1024 * 1024 + 1,
      },
    );
    expect(tooLarge.statusCode).toBe(422);
    expect(tooLarge.json<{ code: string }>().code).toBe('files.too_large');
    // Over the contract's absolute limit: refused by validation.
    expect(
      (
        await requestUpload(franchiseA, adminA, encode('%PDF-1.7'), 'application/pdf', {
          sizeBytes: 100 * 1024 * 1024 + 1,
        })
      ).statusCode,
    ).toBe(400);

    // More bytes than declared: S3 refuses the POST (content-length-range).
    const declared = encode('%PDF-1.7\nsmall\n');
    const created = (await requestUpload(franchiseA, adminA, declared)).json<UploadResponse>();
    const bigger = encode('%PDF-1.7\nsmall, then a lot more than was declared\n');
    const refused = await postToS3(created.upload, bigger);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('EntityTooLarge');
    // Completing anyway: nothing is stored, so the check rejects it.
    await call('POST', `/v1/tenants/${franchiseA}/files/${created.file.id}/complete`, adminA);
    await verify(franchiseA, created.file.id);
    expect((await fileState(franchiseA, created.file.id, adminA)).rejectionReason).toBe(
      'object_missing',
    );
  });

  it('lets an HQ admissions officer upload admissions evidence into a franchise (inherited grant)', async () => {
    const bytes = encode('%PDF-1.7\nHQ admissions officer evidence\n');
    const fileId = await uploadAndCheck(franchiseA, hqAdmissionsOfficer, bytes);

    expect(await fileState(franchiseA, fileId, hqAdmissionsOfficer)).toMatchObject({
      status: 'available',
      scanStatus: 'clean',
    });
  });

  it('refuses an upload under a purpose the caller may not upload for (security review S2)', async () => {
    // A counsellor holds core.file.upload, but not the due-diligence or
    // agreement permissions those purposes need.
    const pdf = encode('%PDF-1.7\nnot for counsellors\n');
    for (const purpose of ['franchise.due_diligence', 'franchise.agreement']) {
      const response = await call('POST', `/v1/tenants/${franchiseA}/files`, adminA, {
        purpose,
        contentType: 'application/pdf',
        sizeBytes: pdf.length,
        sha256: sha256Hex(pdf),
      });
      expect({ purpose, status: response.statusCode }).toEqual({ purpose, status: 403 });
      expect(response.json<{ code: string }>().code).toBe('files.purpose_not_allowed');
    }
  });

  it('refuses a type the purpose does not allow and other declared hashes', async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
    const agreement = await call('POST', `/v1/tenants/${franchiseA}/files`, adminA, {
      purpose: 'franchise.agreement',
      contentType: 'image/png',
      sizeBytes: png.length,
      sha256: sha256Hex(png),
    });
    expect(agreement.statusCode).toBe(422);
    expect(agreement.json<{ code: string }>().code).toBe('files.type_not_allowed');

    // Bytes other than the hashed ones: the checksum check rejects them.
    const bytes = encode('%PDF-1.7\nreal bytes\n');
    const created = (
      await requestUpload(franchiseA, adminA, bytes, 'application/pdf', {
        sha256: sha256Hex(encode('%PDF-1.7\nother bytes\n')),
      })
    ).json<UploadResponse>();
    await postToS3(created.upload, bytes);
    await call('POST', `/v1/tenants/${franchiseA}/files/${created.file.id}/complete`, adminA);
    await verify(franchiseA, created.file.id);
    expect((await fileState(franchiseA, created.file.id, adminA)).rejectionReason).toBe(
      'checksum_mismatch',
    );
  });

  it('never lets the client choose the S3 key or bucket', async () => {
    const bytes = encode('%PDF-1.7\nkey test\n');
    for (const extra of [
      { key: `tenants/${franchiseB}/files/${randomUUID()}` },
      { bucket: 'another-bucket' },
      { s3Key: 'anything' },
    ]) {
      const response = await call('POST', `/v1/tenants/${franchiseA}/files`, adminA, {
        purpose: 'admissions.evidence',
        contentType: 'application/pdf',
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes),
        ...extra,
      });
      expect(response.statusCode).toBe(400);
    }
    const created = (await requestUpload(franchiseA, adminA, bytes)).json<UploadResponse>();
    // The signed policy names the server-built key under franchise A.
    expect(created.upload.fields.key).toBe(
      fileObjectKey({
        tenantId: franchiseA,
        fileId: created.file.id,
        classification: 'confidential',
      }),
    );
    expect(created.upload.url).toBe(`${floci.endpoint}/${floci.bucket}`);
    // Changing the key in the form breaks the signed policy.
    const form = new FormData();
    for (const [name, value] of Object.entries(created.upload.fields)) {
      form.append(name, name === 'key' ? `tenants/${franchiseB}/files/${created.file.id}` : value);
    }
    form.append('file', new Blob([Buffer.from(bytes)]));
    expect((await fetch(created.upload.url, { method: 'POST', body: form })).status).toBe(403);

    // The database builds the key itself: no role may write it.
    const owner = await connect('app_api', DB);
    try {
      await expect(
        owner.query(
          `INSERT INTO core.files (tenant_id, purpose, module, s3_key, sha256, size_bytes,
                                   content_type, classification, retention_category,
                                   uploaded_by, upload_expires_at)
           VALUES ($1, 'admissions.evidence', 'admissions', 'elsewhere', sha256('x'::bytea),
                   1, 'application/pdf', 'confidential', 'x', $2, now() + interval '1 minute')`,
          [franchiseA, adminA.personId],
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|428C9)$/) });
    } finally {
      await owner.end();
    }
  });

  it("answers 404 for another tenant's files and routes (TEN-01, API-2)", async () => {
    const bytes = encode('%PDF-1.7\nfranchise B only\n');
    const fileB = await uploadAndCheck(franchiseB, adminB, bytes);

    // Franchise A's counsellor: B's tenant path, and B's file under A's path.
    for (const [method, url] of [
      ['POST', `/v1/tenants/${franchiseB}/files`],
      ['GET', `/v1/tenants/${franchiseB}/files/${fileB}`],
      ['GET', `/v1/tenants/${franchiseB}/files/${fileB}/download`],
      ['POST', `/v1/tenants/${franchiseB}/files/${fileB}/complete`],
      ['GET', `/v1/tenants/${franchiseA}/files/${fileB}`],
      ['GET', `/v1/tenants/${franchiseA}/files/${fileB}/download`],
      ['POST', `/v1/tenants/${franchiseA}/files/${fileB}/complete`],
    ] as const) {
      const body =
        method === 'POST' && url.endsWith('/files')
          ? {
              purpose: 'admissions.evidence',
              contentType: 'application/pdf',
              sizeBytes: bytes.length,
              sha256: sha256Hex(bytes),
            }
          : undefined;
      const response = await call(method, url, adminA, body);
      expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
    }
    // A role without the file permissions (the HQ staff administrator)
    // cannot read franchise B's file either.
    const hqStaff = await app.inject({
      method: 'GET',
      url: `/v1/tenants/${franchiseB}/files/${fileB}`,
      headers: { authorization: `Bearer ${await staffToken(seeded.operator, true)}` },
    });
    expect([403, 404]).toContain(hqStaff.statusCode);
  });

  it('lets only the uploader complete an upload, once', async () => {
    const bytes = encode('%PDF-1.7\nuploader only\n');
    const created = (await requestUpload(franchiseA, adminA, bytes)).json<UploadResponse>();
    await postToS3(created.upload, bytes);
    const url = `/v1/tenants/${franchiseA}/files/${created.file.id}/complete`;

    // Another counsellor of the same tenant: 404, as if the file did not
    // exist (security review S3).
    expect((await call('POST', url, secondAdminA)).statusCode).toBe(404);
    expect((await call('POST', url, adminA)).statusCode).toBe(200);
    const again = await call('POST', url, adminA);
    expect(again.statusCode).toBe(409);
    expect(again.json<{ code: string }>().code).toBe('files.upload_already_completed');
  });

  it('replays an upload request with the same key and creates one file', async () => {
    const bytes = encode('%PDF-1.7\nreplay\n');
    const key = `files-${randomUUID()}`;
    const body = {
      purpose: 'admissions.evidence',
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
      sha256: sha256Hex(bytes),
    };
    const send = async () =>
      app.inject({
        method: 'POST',
        url: `/v1/tenants/${franchiseA}/files`,
        headers: {
          authorization: `Bearer ${await staffToken(adminA)}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        payload: JSON.stringify(body),
      });
    const first = await send();
    const second = await send();

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(second.json<UploadResponse>().file.id).toBe(first.json<UploadResponse>().file.id);
  });

  it('keeps file rows inside their tenant for every login role (cross-tenant kit)', async () => {
    const violations = await checkCrossTenantIsolation({
      database: DB,
      table: 'core.files',
      tenantColumn: 'tenant_id',
      own: franchiseA,
      other: franchiseB,
      updateColumn: 'updated_at',
      readers: ['app_api', 'app_worker'],
      insertProbe: (tenantId) =>
        sql`INSERT INTO core.files (tenant_id, purpose, module, sha256, size_bytes, content_type,
                                    classification, retention_category, uploaded_by,
                                    upload_expires_at)
            VALUES (${tenantId}::uuid, 'admissions.evidence', 'admissions',
                    sha256('x'::bytea), 1, 'application/pdf', 'confidential',
                    'admissions_evidence', ${adminA.personId}::uuid,
                    now() + interval '5 minutes')`,
    });

    expect(violations).toEqual([]);
  });

  it('holds the status steps and the server-built key in the database', async () => {
    const bytes = encode('%PDF-1.7\nstatus steps\n');
    const created = (await requestUpload(franchiseA, adminA, bytes)).json<UploadResponse>();
    const inA = { tenantIds: [franchiseA], personId: null, scopeAll: false } as const;

    const key = await withTransactionContext(worker.writer, inA, async (tx) => {
      const result = await tx.execute<{ s3_key: string }>(
        sql`SELECT f.s3_key FROM core.files f
             WHERE f.tenant_id = ${franchiseA}::uuid AND f.id = ${created.file.id}::uuid`,
      );
      return result.rows[0]?.s3_key;
    });
    expect(key).toBe(
      fileObjectKey({
        tenantId: franchiseA,
        fileId: created.file.id,
        classification: 'confidential',
      }),
    );
    // A file awaiting its upload can never jump to available, not even for the worker.
    const failure = await failureOf(
      withTransactionContext(worker.writer, inA, (tx) =>
        tx.execute(
          sql`UPDATE core.files SET status = 'available', scan_status = 'clean',
                     s3_version_id = 'v1', scanned_at = now()
               WHERE tenant_id = ${franchiseA}::uuid AND id = ${created.file.id}::uuid`,
        ),
      ),
    );
    expect(failure.code).toBe('23514');
    expect(failure.message).toContain('core.file_transition');
    // The API can never write a scan result or a pinned version (column grants).
    const apiFailure = await failureOf(
      withTransactionContext(
        api.writer,
        { tenantIds: [franchiseA], personId: adminA.personId, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE core.files SET scan_status = 'clean', s3_version_id = 'v1'
                 WHERE tenant_id = ${franchiseA}::uuid AND id = ${created.file.id}::uuid`,
          ),
      ),
    );
    expect(apiFailure.code).toBe('42501');
  });
});
