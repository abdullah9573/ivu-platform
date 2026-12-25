import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { normalizeEmail, personKeyId } from '../../key-store/key-store.js';
import type { LocalKeyStore } from '../../key-store/testing/local-key-store.js';
import type { DatabaseClients } from '../clients.js';
import { withTransactionContext, type TransactionContext } from '../context/transaction-context.js';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { MIGRATOR_ROLE } from '../roles.js';
import { connect, type TestDatabase } from './test-database.js';

// Fixtures for the identity tests (Milestone 0 task 12). Persons are
// created through the real definer functions with personal data encrypted
// by the local key store. Two things have no application path in Milestone
// 0 and are set up here as their NOLOGIN owner role, from the migration
// owner's connection (app_migrator holds SET on each fn_* role):
//
// - franchise, master franchise and centre tenants, which need an approved
//   source from the franchise module (D13);
// - the first approved grant of a role (bootstrap runbook, DM-5), which the
//   role-grant guard still checks.
//
// Fake data only: example.com addresses and made-up names.

/** The issuer of fake accounts (the local realm URL, as in the token factory). */
export const FAKE_ISSUER = 'http://localhost:8180/realms/ivu';

/** A person created for a test. */
export interface FakePerson {
  readonly personId: string;
  /** Keycloak user id of the person's account, if any. */
  readonly subject: string | undefined;
  readonly email: string;
}

/** The context of a signed-in person without any tenant scope. */
export function selfContext(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

/** The context of a signed-in person with this tenant scope. */
export function staffContext(personId: string, tenantIds: readonly string[]): TransactionContext {
  return { tenantIds, personId, scopeAll: false };
}

async function sealed(keyStore: LocalKeyStore, dekId: string, value: string): Promise<Buffer> {
  return Buffer.from((await keyStore.encrypt(personKeyId(dekId), Buffer.from(value))).bytes);
}

/** A unique fake email address. */
export function fakeEmail(label: string): string {
  return `${label}.${randomUUID().slice(0, 8)}@example.com`;
}

/** Registers a self-registered person with an account (core.register_person) on app_api. */
export async function registerFakePerson(
  api: DatabaseClients,
  keyStore: LocalKeyStore,
  email: string = fakeEmail('person'),
): Promise<FakePerson & { readonly subject: string }> {
  const subject = randomUUID();
  const dekId = await keyStore.createDataKey();
  const index = await keyStore.blindIndex('email', normalizeEmail(email));
  const personId = await withTransactionContext(
    api.writer,
    { tenantIds: [], personId: null, scopeAll: false },
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.register_person(${FAKE_ISSUER}, ${subject}, NULL, NULL,
                                        ${dekId}::uuid, ${await sealed(keyStore, dekId, 'Alex')},
                                        ${await sealed(keyStore, dekId, 'Example')},
                                        ${await sealed(keyStore, dekId, normalizeEmail(email))},
                                        ${index.hmac}, ${index.keyVersion})::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
  return { personId, subject, email };
}

/** A new staff person in a tenant (core.create_staff_person), as the given caller. */
export async function createFakeStaffPerson(
  clients: DatabaseClients,
  context: TransactionContext,
  keyStore: LocalKeyStore,
  tenantId: string,
  options: {
    readonly email?: string;
    readonly validTo?: Date;
    readonly kind?: 'staff' | 'contractor' | 'owner';
  } = {},
): Promise<FakePerson & { readonly membershipId: string }> {
  const email = options.email ?? fakeEmail('staff');
  const dekId = await keyStore.createDataKey();
  const index = await keyStore.blindIndex('email', normalizeEmail(email));
  return withTransactionContext(clients.writer, context, async (tx) => {
    const result = await tx.execute<{ person_id: string; membership_id: string }>(
      sql`SELECT new_person_id::text AS person_id, new_membership_id::text AS membership_id
            FROM core.create_staff_person(${tenantId}::uuid, ${options.kind ?? 'staff'},
                                          'Example title', NULL, NULL,
                                          ${dekId}::uuid, ${await sealed(keyStore, dekId, 'Sam')},
                                          ${await sealed(keyStore, dekId, 'Sample')},
                                          ${await sealed(keyStore, dekId, normalizeEmail(email))},
                                          ${index.hmac}, NULL, NULL, ${index.keyVersion},
                                          ${options.validTo?.toISOString() ?? null}::timestamptz)`,
    );
    const row = result.rows[0]!;
    return { personId: row.person_id, membershipId: row.membership_id, subject: undefined, email };
  });
}

/** Runs `work` as a NOLOGIN owner role on a migration-owner connection, in one transaction. */
export async function asOwnerRole<T>(
  database: TestDatabase,
  ownerRole:
    | 'fn_core_tenancy'
    | 'fn_core_grants'
    | 'fn_core_identity'
    | 'fn_core_memberships'
    | 'fn_core_person_links',
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connect(MIGRATOR_ROLE, database);
  try {
    await client.query('BEGIN');
    // Test-only: acting as the function owner bypasses the function's own
    // checks, exactly what the bootstrap runbook does (DM-5).
    await client.query(`SET ROLE ${ownerRole}`);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * A franchise-network tenant under `parentId`, inserted as fn_core_tenancy
 * with a made-up source, for tests that do not need the franchise
 * application path (core.create_franchise_tenant(), Milestone 1 task 19;
 * centres wait for centre requests, D13).
 */
export async function createNetworkTenant(
  database: TestDatabase,
  type: 'master_franchise' | 'franchise' | 'centre',
  parentId: string,
  name: string,
  /**
   * The inserted status. A franchise or master franchise is born `approved`
   * (Milestone 1 task 15, core.tenant_birth_status_guard()); the lifecycle
   * functions move it on.
   */
  status: string = type === 'centre' ? 'active' : 'approved',
  /** The tenant's country; the test country XA unless a test needs another. */
  countryCode = 'XA',
): Promise<string> {
  const id = randomUUID();
  const sourceType = type === 'centre' ? 'centre_request' : 'franchise_application';
  return asOwnerRole(database, 'fn_core_tenancy', async (client) => {
    await client.query(
      `INSERT INTO core.tenants (id, type, name, country_code, home_cell, timezone, status,
                                 source_type, source_id)
       VALUES ($1, $2, $3, $7, 'cell-1', 'UTC', $6, $4, $5)`,
      [id, type, name, sourceType, randomUUID(), status, countryCode],
    );
    await client.query(
      `INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id) VALUES ($1, now(), $2)`,
      [id, parentId],
    );
    await client.query(
      `INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
       SELECT $1::uuid, $1::uuid, 0
       UNION ALL
       SELECT c.ancestor_id, $1::uuid, c.depth + 1 FROM core.tenant_closure c
        WHERE c.descendant_id = $2::uuid`,
      [id, parentId],
    );
    return id;
  });
}

/**
 * An approved grant set up as fn_core_grants (the bootstrap runbook): the
 * role-grant guard still runs, so the approver must differ from the grantee
 * and, for a privileged role, from the requester.
 */
export async function bootstrapGrant(
  database: TestDatabase,
  grant: {
    readonly tenantId: string;
    readonly membershipId: string;
    readonly roleCode: string;
    readonly requestedBy: string;
    readonly approvedBy: string;
    readonly scopeObject?: { readonly type: string; readonly id: string };
    /** Break-glass needs a purpose, an end and a second approver. */
    readonly breakGlass?: { readonly secondApprovedBy: string; readonly validTo: Date };
    /** The second approver of a standard grant of a two-person role (task 1). */
    readonly secondApprovedBy?: string;
  },
): Promise<string> {
  return asOwnerRole(database, 'fn_core_grants', async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO core.role_grants (tenant_id, membership_id, role_id, scope_object_type,
                                     scope_object_id, valid_from, requested_by, kind, purpose,
                                     valid_to)
       SELECT $1, $2, r.id, $4, $5, now(), $6, $7, $8, $9 FROM core.roles r WHERE r.code = $3
       RETURNING id::text`,
      [
        grant.tenantId,
        grant.membershipId,
        grant.roleCode,
        grant.scopeObject?.type ?? null,
        grant.scopeObject?.id ?? null,
        grant.requestedBy,
        grant.breakGlass === undefined ? 'standard' : 'break_glass',
        grant.breakGlass === undefined ? null : 'Example incident response',
        grant.breakGlass?.validTo ?? null,
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('unknown role code');
    await client.query(
      `UPDATE core.role_grants SET status = 'approved', approved_by = $3, approved_at = now(),
                                   second_approver_id = $4
        WHERE tenant_id = $1 AND id = $2`,
      [
        grant.tenantId,
        id,
        grant.approvedBy,
        grant.breakGlass?.secondApprovedBy ?? grant.secondApprovedBy ?? null,
      ],
    );
    return id;
  });
}

/** The HQ operator of the tests and the two runbook people who set them up. */
export interface SeededOperator {
  readonly operator: FakePerson & { readonly subject: string; readonly membershipId: string };
  readonly runbookA: FakePerson;
  readonly runbookB: FakePerson;
}

/**
 * An HQ operator with an approved hq_staff_admin grant on the HQ tenant, set
 * up as the bootstrap runbook would (docs/runbooks/hq-bootstrap-grants.md):
 * a seed membership as fn_core_memberships and a grant requested and
 * approved by two other people. The role inherits down, so the operator
 * holds the core.* staff permissions on every tenant.
 */
export async function seedOperator(
  database: TestDatabase,
  api: DatabaseClients,
  keyStore: LocalKeyStore,
): Promise<SeededOperator> {
  const operator = await registerFakePerson(api, keyStore, fakeEmail('operator'));
  const runbookA = await registerFakePerson(api, keyStore, fakeEmail('runbook-a'));
  const runbookB = await registerFakePerson(api, keyStore, fakeEmail('runbook-b'));
  const membershipId = randomUUID();
  await asOwnerRole(database, 'fn_core_memberships', (client) =>
    client.query(
      `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
       VALUES ($1, $2, $3, 'staff', 'seed', now())`,
      [HQ_TENANT_ID, membershipId, operator.personId],
    ),
  );
  await bootstrapGrant(database, {
    tenantId: HQ_TENANT_ID,
    membershipId,
    roleCode: 'hq_staff_admin',
    requestedBy: runbookA.personId,
    approvedBy: runbookB.personId,
  });
  return { operator: { ...operator, membershipId }, runbookA, runbookB };
}

/** Adds the user-assigned test country XA (and currency XTS) as app_refdata_sync. */
export async function seedTestCountry(database: TestDatabase): Promise<void> {
  const sync = await connect('app_refdata_sync', database);
  try {
    await sync.query(`
      INSERT INTO ref.currencies (code, name, minor_unit_exponent) VALUES ('XTS', 'Test currency', 2)
        ON CONFLICT DO NOTHING;
      INSERT INTO ref.countries (code, name, default_currency, default_timezone) VALUES
        ('XA', 'Example Country A', 'XTS', 'UTC') ON CONFLICT DO NOTHING;`);
  } finally {
    await sync.end();
  }
}

/** The SQLSTATE and messages of a failed database call (drizzle wraps pg errors in `cause`). */
export interface DatabaseFailure {
  readonly code: string | undefined;
  readonly message: string;
}

/** Awaits a call that must fail; returns its SQLSTATE and messages, or throws if it succeeded. */
export async function failureOf(call: Promise<unknown>): Promise<DatabaseFailure> {
  try {
    await call;
  } catch (error) {
    let code: string | undefined;
    const messages: string[] = [];
    let current: unknown = error;
    while (current instanceof Error) {
      messages.push(current.message);
      const candidate = (current as { code?: unknown }).code;
      if (code === undefined && typeof candidate === 'string') code = candidate;
      current = current.cause;
    }
    return { code, message: messages.join(' | ') };
  }
  throw new Error('expected the call to fail');
}

/**
 * Makes an existing person a staff member of a tenant the real way: an
 * invitation by `inviter` (in `inviterContext`), accepted in the person's
 * own session. Returns the membership id.
 */
export async function joinTenant(
  inviterClients: DatabaseClients,
  inviterContext: TransactionContext,
  inviteeClients: DatabaseClients,
  keyStore: LocalKeyStore,
  person: FakePerson,
  tenantId: string,
): Promise<string> {
  const token = `${tenantId}.${randomBytes(32).toString('base64url')}`;
  const email = normalizeEmail(person.email);
  const index = await keyStore.blindIndex('email', email);
  const dekId = await keyStore.createDataKey();
  const emailEnc = Buffer.from(
    (await keyStore.encrypt(personKeyId(dekId), Buffer.from(email, 'utf8'))).bytes,
  );
  const invitationId = await withTransactionContext(
    inviterClients.writer,
    inviterContext,
    async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.invite_member_v2(${tenantId}::uuid, 'staff', NULL, ${index.hmac},
                                         ${index.keyVersion}, ${emailEnc},
                                         ${dekId}::uuid)::text AS id`,
      );
      return result.rows[0]!.id;
    },
  );
  // The token the invitation email would carry: only the email job makes
  // one (Milestone 2 task 3); the fixture stores its hash as the job's
  // definer does, as that definer's owner.
  const database = inviterClients.writerPool.options.database as TestDatabase;
  await asOwnerRole(database, 'fn_core_memberships', (client) =>
    client.query('UPDATE core.invitations SET token_sha256 = $1 WHERE id = $2::uuid', [
      createHash('sha256').update(token).digest(),
      invitationId,
    ]),
  );
  return withTransactionContext(inviteeClients.writer, selfContext(person.personId), async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT core.accept_invitation(${token})::text AS id`,
    );
    return result.rows[0]!.id;
  });
}
