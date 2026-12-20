import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  DecryptMeter,
  HQ_TENANT_ID,
  loadCallerAccess,
  UnconfiguredKeyStore,
  withTransactionContext,
  type DatabaseClients,
  type TransactionContext,
} from '../../../platform/index.js';
import { InMemoryIdentityStore } from '../../../platform/auth/testing/in-memory-identity-store.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { readOwnDisplayName } from '../me/application/display-name.js';
import { RegistrationController } from './api/registration.controller.js';
import {
  createNetworkTenant,
  failureOf,
  fakeEmail,
  seedOperator,
  seedTestCountry,
  selfContext,
  staffContext,
  type FakePerson,
} from '../../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import {
  createStaffPerson,
  findPersonsByEmail,
  readPersonName,
  registerPerson,
  UnverifiedEmailError,
  type VerifiedEmailClaims,
} from '../index.js';

// Personal data is encrypted per person behind the key-store interface, with
// keyed HMAC blind indexes (database design D14; data model 2.19.10; threat
// model PG-10, TOP-8; Milestone 0 task 12). The database holds only
// envelopes and HMACs, a person is found by email without decrypting, and
// every decrypt call is metered per principal.

const DB = 'scratch_persons';

function selfContextOf(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

describe('personal data (D14, PG-10)', () => {
  const alerts: string[] = [];
  const keyStore = new LocalKeyStore({
    nodeEnv: 'test',
    meter: new DecryptMeter({
      limit: 3,
      windowMs: 60_000,
      onLimitExceeded: (principal) => alerts.push(`${principal.kind}:${principal.id}`),
    }),
  });
  let hq: DatabaseClients;
  let api: DatabaseClients;
  let franchiseA: string;
  let franchiseB: string;
  let operator: FakePerson;

  /**
   * The HQ staff administrator's real context: tenants from their grants
   * (loadCallerAccess), on the app_api pool. Never all-tenant scope: the
   * role does not allow it (review R3-5).
   */
  async function operatorContext(): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, operator.personId);
    return staffContext(operator.personId, access.tenantIds);
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    hq = createTestClients('app_api_hq', DB);
    api = createTestClients('app_api', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    ({ operator } = await seedOperator(DB, api, keyStore));
  });

  afterAll(async () => {
    await Promise.all([hq.close(), api.close()]);
  });

  it('stores only key-store envelopes and blind indexes, never the clear text', async () => {
    const email = fakeEmail('Envelope.Person');
    const { personId } = await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      createStaffPerson(tx, keyStore, {
        tenantId: franchiseA,
        kind: 'staff',
        email,
        givenName: 'Robin',
        familyName: 'Placeholder',
        phone: '+10000000000',
      }),
    );

    const row = await withTransactionContext(api.writer, await operatorContext(), async (tx) => {
      const result = await tx.execute<{ text: string; header: string; hmac_length: number }>(
        sql`SELECT p::text AS text, encode(substr(p.email_enc, 1, 4), 'hex') AS header,
                   length(p.email_hmac) AS hmac_length
              FROM core.person_pii p WHERE p.person_id = ${personId}::uuid`,
      );
      return result.rows[0]!;
    });
    expect(row.header).toBe('49564501');
    expect(row.hmac_length).toBe(32);
    for (const clear of ['Robin', 'Placeholder', email.toLowerCase(), '10000000000']) {
      expect(row.text).not.toContain(clear);
      expect(row.text).not.toContain(Buffer.from(clear).toString('hex'));
    }
  });

  it('registers a person only with an email the identity provider verified (S3, D5)', async () => {
    const register = (emailVerified: boolean) =>
      withTransactionContext(api.writer, { tenantIds: [], personId: null, scopeAll: false }, (tx) =>
        registerPerson(tx, keyStore, {
          issuer: 'http://localhost:8180/realms/ivu',
          subject: `fake-subject-${emailVerified ? 'verified' : 'unverified'}`,
          verifiedEmail: { email: fakeEmail('claims'), emailVerified } as VerifiedEmailClaims,
          givenName: 'Riley',
          familyName: 'Example',
        }),
      );

    await expect(register(false)).rejects.toBeInstanceOf(UnverifiedEmailError);
    const personId = await register(true);
    const verified = await withTransactionContext(
      api.writer,
      selfContextOf(personId),
      async (tx) => {
        const result = await tx.execute<{ verified: boolean }>(
          sql`SELECT email_verified_at IS NOT NULL AS verified FROM core.person_pii
             WHERE person_id = ${personId}::uuid`,
        );
        return result.rows[0]?.verified;
      },
    );
    expect(verified).toBe(true);
  });

  it('refuses clear text in an encrypted column (envelope CHECK)', async () => {
    const failure = await failureOf(
      withTransactionContext(api.writer, { tenantIds: [], personId: null, scopeAll: false }, (tx) =>
        tx.execute(sql`SELECT core.register_person(
                         'http://localhost:8180/realms/ivu', 'fake-subject-clear-text', NULL, NULL,
                         '01900000-0000-7000-8000-0000000000d1'::uuid,
                         convert_to('Clear Name', 'UTF8'), NULL,
                         convert_to('clear@example.com', 'UTF8'),
                         decode(repeat('ab', 32), 'hex'), 1)`),
      ),
    );

    expect(failure.code).toBe('23514');
  });

  it('finds a person by email through the blind index, only where the caller may see them', async () => {
    const email = fakeEmail('Lookup.Person');
    const { personId } = await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      createStaffPerson(tx, keyStore, {
        tenantId: franchiseA,
        kind: 'staff',
        email,
        givenName: 'Jordan',
        familyName: 'Sample',
      }),
    );
    const find = (context: TransactionContext, value: string) =>
      withTransactionContext(api.writer, context, (tx) => findPersonsByEmail(tx, keyStore, value));

    // Spelling differences normalize to the same blind index.
    expect(
      await find(staffContext(operator.personId, [franchiseA]), `  ${email.toUpperCase()} `),
    ).toEqual([personId]);
    expect(await find(staffContext(operator.personId, [franchiseB]), email)).toEqual([]);
    expect(await find(selfContext(personId), email)).toEqual([personId]);
    expect(await find(selfContext(operator.personId), email)).toEqual([]);
  });

  it('decrypts through the key store and meters decrypt calls per principal', async () => {
    const { personId } = await withTransactionContext(api.writer, await operatorContext(), (tx) =>
      createStaffPerson(tx, keyStore, {
        tenantId: franchiseA,
        kind: 'staff',
        email: fakeEmail('metered'),
        givenName: 'Casey',
        familyName: 'Demo',
      }),
    );
    const reader = { kind: 'person', id: operator.personId } as const;
    const read = () =>
      withTransactionContext(api.writer, staffContext(operator.personId, [franchiseA]), (tx) =>
        readPersonName(tx, keyStore, reader, personId),
      );

    expect(await read()).toEqual({ givenName: 'Casey', familyName: 'Demo' });
    expect(keyStore.meter.countFor(reader)).toBe(2);
    expect(alerts).toEqual([]);
    await read();

    expect(keyStore.meter.countFor(reader)).toBe(4);
    expect(alerts).toEqual([`person:${operator.personId}`]);
  });

  it('keeps the blind-index key outside every database role (no HMAC key or function in the database)', async () => {
    const migrator = await connect('app_migrator', DB);
    try {
      const { rows } = await migrator.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('core', 'app') AND p.proname ~ '(hmac|blind|decrypt|encrypt)'`,
      );
      const { rows: extensions } = await migrator.query<{ name: string }>(
        `SELECT extname AS name FROM pg_catalog.pg_extension WHERE extname = 'pgcrypto'`,
      );
      expect(rows).toEqual([]);
      expect(extensions).toEqual([]);
    } finally {
      await migrator.end();
    }
  });
});

describe('personal-data routes without a configured key store (Milestone 1 task 2, review D1)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const unconfigured = new UnconfiguredKeyStore();
  let api: DatabaseClients;

  beforeAll(() => {
    api = createTestClients('app_api', DB);
  });

  afterAll(async () => {
    await api.close();
  });

  async function accounts(subject: string): Promise<number> {
    const result = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) =>
        tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n
                FROM core.find_account('http://localhost:8180/realms/ivu', ${subject})`,
        ),
    );
    return result.rows[0]!.n;
  }

  it('answers registration with 503 and creates nothing (fail closed)', async () => {
    const controller = new RegistrationController(
      api,
      unconfigured,
      new InMemoryIdentityStore(),
      true,
    );
    const subject = randomUUID();

    const refused = controller.register(
      { givenName: 'Example', familyName: 'Applicant' },
      {
        issuer: 'http://localhost:8180/realms/ivu',
        subject,
        sessionId: randomUUID(),
        clientId: 'ivu-applicant',
        email: fakeEmail('unconfigured'),
        emailVerified: true,
        existingPersonId: undefined,
      },
    );

    await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await accounts(subject)).toBe(0);
  });

  it('shows no display name instead of failing /v1/me', async () => {
    const subject = randomUUID();
    const personId = await withTransactionContext(
      api.writer,
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) =>
        registerPerson(tx, keyStore, {
          issuer: 'http://localhost:8180/realms/ivu',
          subject,
          verifiedEmail: { email: fakeEmail('no-store'), emailVerified: true },
          givenName: 'Nostoreexample',
          familyName: 'Applicant',
        }),
    );

    expect(await readOwnDisplayName(api.reader, unconfigured, personId)).toBeNull();
    expect(await readOwnDisplayName(api.reader, keyStore, personId)).toBe('Nostoreexample');
  });
});
