import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  loadCallerAccess,
  runRowKeySweep,
  withTransactionContext,
  type DatabaseClients,
  type TenantJobHandler,
  type TenantSourceRow,
  type TransactionContext,
} from '../../platform/index.js';
import {
  bootstrapGrant,
  createFakeStaffPerson,
  createNetworkTenant,
  failureOf,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  selfContext,
  staffContext,
  type SeededOperator,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import {
  acceptInvitation,
  INVITATION_EMAIL_KEY_SWEEP,
  inviteMember,
  revokeInvitation,
} from '../identity/index.js';
import { EmailDeliveryJob } from './deliveries/application/email-delivery-job.js';
import { InMemoryEmailSender } from './email/testing/in-memory-email-sender.js';
import { EMAIL_TEMPLATES } from './templates/domain/email-templates.js';
import { IN_APP_TEMPLATES } from './templates/domain/in-app-templates.js';
import { INVITATION_CREATED_TRIGGER } from './triggers/application/invitation-created.js';

// The staff invitation email against the real database (Milestone 2 task 3;
// SRS OPS-05, CMS-AWARD-05; threat model IDN-12; migrations 20270104000000
// and 20270104000100). The job runs as app_worker in the invitation's
// tenant with the in-memory sender; scratch_invitation_email is used only
// by this file.

const DB = 'scratch_invitation_email';
const FROM = 'notifications@example.com';
/** The code in the email: `<tenant id>.<43 base64url characters>`. */
const CODE = /\b([0-9a-f-]{36}\.[A-Za-z0-9_-]{43})\b/;

describe('staff invitation email (M2-3, CMS-AWARD-05, IDN-12)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let owner: pg.Client;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let adminA: string;
  let sender: InMemoryEmailSender;
  let job: EmailDeliveryJob;
  let logged: string[];

  const asAdminA = (): TransactionContext => staffContext(adminA, [franchiseA]);
  const inTenant = (tenantId: string): TransactionContext => ({
    tenantIds: [tenantId],
    personId: null,
    scopeAll: false,
  });

  /** One run of the job as TenantJobWorker runs it (load and handle, then after commit). */
  async function runJob<Row extends TenantSourceRow>(
    handler: TenantJobHandler<Row>,
    tenantId: string,
    sourceId: string,
  ): Promise<'refused' | 'done'> {
    const row = await withTransactionContext(worker.writer, inTenant(tenantId), async (tx) => {
      const loaded = await handler.load(tx, sourceId);
      if (loaded === null || loaded.tenantId !== tenantId) return null;
      await handler.handle(tx, loaded, { tenantId, sourceId, correlationId: randomUUID() });
      return loaded;
    });
    if (row === null) return 'refused';
    await handler.afterCommit?.(row, { tenantId, sourceId, correlationId: randomUUID() });
    return 'done';
  }

  /** An invitation of franchise A for `email`, made by its administrator. */
  async function invite(email: string): Promise<string> {
    const created = await withTransactionContext(api.writer, asAdminA(), (tx) =>
      inviteMember(tx, keyStore, { tenantId: franchiseA, kind: 'staff', email }),
    );
    return created.invitationId;
  }

  /** Moves an invitation past its end (test-only, as the owner). */
  async function expire(invitationId: string): Promise<void> {
    await owner.query(
      `UPDATE core.invitations SET created_at = now() - interval '2 days',
                                   expires_at = now() - interval '1 second'
        WHERE id = $1::uuid`,
      [invitationId],
    );
  }

  /** Every stored text of the invitation's deliveries, outbox events and row (the owner reads it all). */
  async function storedText(invitationId: string): Promise<string> {
    const { rows } = await owner.query<{ text: string }>(
      `SELECT d::text AS text FROM notifications.deliveries d WHERE d.subject_id = $1::uuid
       UNION ALL SELECT o::text FROM core.outbox o WHERE o.aggregate_id = $1::uuid
       UNION ALL SELECT i::text FROM core.invitations i WHERE i.id = $1::uuid`,
      [invitationId],
    );
    return rows.map((row) => row.text).join('\n');
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    owner = await connect('app_migrator', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    seeded = await seedOperator(DB, api, keyStore);
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const admin = await createFakeStaffPerson(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      keyStore,
      franchiseA,
    );
    await bootstrapGrant(DB, {
      tenantId: franchiseA,
      membershipId: admin.membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    adminA = admin.personId;
    // Test-only owner policies in this scratch copy: the owner reads rows whole.
    await owner.query(`
      CREATE POLICY test_owner_select ON notifications.deliveries FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_select ON core.invitations FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_select ON core.outbox FOR SELECT TO app_migrator USING (true);
      CREATE POLICY test_owner_update ON core.invitations FOR UPDATE TO app_migrator
        USING (true) WITH CHECK (true);`);
  });

  beforeEach(() => {
    sender = new InMemoryEmailSender();
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
    job = new EmailDeliveryJob({
      db: worker.writer,
      sender,
      keyStore,
      fromAddress: FROM,
      alert: () => undefined,
      templates: EMAIL_TEMPLATES,
      inAppTemplates: IN_APP_TEMPLATES,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await owner.end();
    await Promise.all([api.close(), worker.close()]);
  });

  it('writes one invitation event with the id only', async () => {
    const email = fakeEmail('event');
    const invitationId = await invite(email);

    const { rows } = await owner.query<{ event_type: string; payload: unknown }>(
      `SELECT event_type, payload FROM core.outbox WHERE aggregate_id = $1::uuid`,
      [invitationId],
    );
    expect(rows).toEqual([
      { event_type: 'core.invitation.created', payload: { invitation_id: invitationId } },
    ]);
    expect(await storedText(invitationId)).not.toContain(email);
  });

  it('a redelivered event sends one email whose code accepts, never stored or logged', async () => {
    const invitee = await registerFakePerson(api, keyStore, fakeEmail('invitee'));
    const invitationId = await invite(invitee.email);
    const handler = job.handler(INVITATION_CREATED_TRIGGER);

    // The same event handled twice, as after a redelivery: one email.
    await runJob(handler, franchiseA, invitationId);
    await runJob(handler, franchiseA, invitationId);
    // The event is on franchise A: a job in another tenant is refused.
    expect(await runJob(handler, franchiseB, invitationId)).toBe('refused');

    expect(sender.accepted).toHaveLength(1);
    const [message] = sender.accepted;
    expect(message).toMatchObject({
      from: FROM,
      to: invitee.email,
      subject: 'You are invited to join IVU',
      templateCode: 'identity.invitation',
    });
    const code = CODE.exec(message!.text)?.[1];
    expect(code?.startsWith(`${franchiseA}.`)).toBe(true);
    // No link: the code is never in a URL.
    expect(message!.text).not.toMatch(/https?:\/\//);
    const secret = code!.split('.')[1]!;
    expect(await storedText(invitationId)).not.toContain(secret);
    expect(logged.join('\n')).not.toContain(secret);

    const membershipId = await withTransactionContext(
      api.writer,
      selfContext(invitee.personId),
      (tx) => acceptInvitation(tx, code!),
    );
    expect(membershipId).toBeDefined();
  });

  it('sends nothing for a revoked or expired invitation', async () => {
    const revoked = await invite(fakeEmail('revoked'));
    await withTransactionContext(api.writer, asAdminA(), (tx) =>
      revokeInvitation(tx, { tenantId: franchiseA, invitationId: revoked }),
    );
    const expired = await invite(fakeEmail('expired'));
    await expire(expired);
    // An invitation made before this change has no address: never emailed.
    const older = await invite(fakeEmail('older'));
    await owner.query(
      `UPDATE core.invitations SET email_enc = NULL, email_dek_id = NULL WHERE id = $1::uuid`,
      [older],
    );
    const handler = job.handler(INVITATION_CREATED_TRIGGER);

    await runJob(handler, franchiseA, revoked);
    await runJob(handler, franchiseA, expired);
    await runJob(handler, franchiseA, older);

    expect(sender.accepted).toHaveLength(0);
  });

  it('never replaces the token after the attempt lost its lease (review finding 1)', async () => {
    const invitationId = await invite(fakeEmail('lease'));
    const hashOf = async () =>
      (
        await owner.query<{ hash: string }>(
          `SELECT encode(token_sha256, 'hex') AS hash FROM core.invitations WHERE id = $1::uuid`,
          [invitationId],
        )
      ).rows[0]!.hash;
    const before = await hashOf();
    const stalled = new EmailDeliveryJob({
      db: worker.writer,
      sender,
      keyStore,
      fromAddress: FROM,
      alert: () => undefined,
      templates: EMAIL_TEMPLATES,
      inAppTemplates: IN_APP_TEMPLATES,
      store: { leaseStillHeld: () => Promise.resolve(false) },
    });

    await expect(
      runJob(stalled.handler(INVITATION_CREATED_TRIGGER), franchiseA, invitationId),
    ).rejects.toThrow('notifications.lease_lost');

    expect(sender.accepted).toHaveLength(0);
    expect(await hashOf()).toBe(before);
  });

  it('refuses an invitation without an address and limits invitations per address per day', async () => {
    // The old definer makes no address: the row trigger refuses it.
    const index = await keyStore.blindIndex('email', fakeEmail('old-path'));
    const oldPath = await failureOf(
      withTransactionContext(api.writer, asAdminA(), (tx) =>
        tx.execute(sql`SELECT core.invite_member(${franchiseA}::uuid, 'staff', NULL,
                                                 ${index.hmac}, ${index.keyVersion},
                                                 ${Buffer.alloc(32, 2)})`),
      ),
    );
    expect(oldPath.message).toContain('core.invitation_invalid');

    const email = fakeEmail('limited');
    for (let count = 0; count < 3; count += 1) await invite(email);
    const fourth = await failureOf(invite(email));
    expect(fourth.message).toContain('core.invitation_rate_limited');
  });

  it('clears the address when an erasure replaces the email index (SEC-08)', async () => {
    const invitationId = await invite(fakeEmail('erased'));
    await owner.query(
      `UPDATE core.invitations SET email_hmac = $1, status = 'revoked' WHERE id = $2::uuid`,
      [Buffer.alloc(32, 3), invitationId],
    );
    const { rows } = await owner.query<{ has_enc: boolean; has_key: boolean }>(
      `SELECT email_enc IS NOT NULL AS has_enc, email_dek_id IS NOT NULL AS has_key
         FROM core.invitations WHERE id = $1::uuid`,
      [invitationId],
    );
    // The key stays for the sweep to destroy.
    expect(rows).toEqual([{ has_enc: false, has_key: true }]);
  });

  it('lets only the worker issue a token, and only for a live invitation of its tenant', async () => {
    const invitationId = await invite(fakeEmail('issue'));
    const hash = Buffer.alloc(32, 1);
    const issue = (role: DatabaseClients, context: TransactionContext, attempt = 1) =>
      withTransactionContext(
        role.writer,
        context,
        async (tx) =>
          (
            await tx.execute<{ issued: boolean }>(
              sql`SELECT core.issue_invitation_token(${invitationId}::uuid, ${hash},
                                                     ${attempt}::int) AS issued`,
            )
          ).rows[0]!.issued,
      );

    const asApi = await failureOf(issue(api, asAdminA()));
    expect(asApi.code).toBe('42501');
    expect(await issue(worker, inTenant(franchiseB))).toBe(false);
    expect(await issue(worker, inTenant(franchiseA), 2)).toBe(true);
    // An earlier attempt that wakes late never replaces it (review finding 1).
    expect(await issue(worker, inTenant(franchiseA), 1)).toBe(false);
    expect(await issue(worker, inTenant(franchiseA), 3)).toBe(true);
  });

  it('shreds the address of an ended invitation and keeps a live one', async () => {
    const live = await invite(fakeEmail('live'));
    const ended = await invite(fakeEmail('ended'));
    await withTransactionContext(api.writer, asAdminA(), (tx) =>
      revokeInvitation(tx, { tenantId: franchiseA, invitationId: ended }),
    );
    // Pending but past its end: ended too.
    const lapsed = await invite(fakeEmail('lapsed'));
    await expire(lapsed);
    const { rows: before } = await owner.query<{ dek: string }>(
      `SELECT email_dek_id::text AS dek FROM core.invitations WHERE id = $1::uuid`,
      [ended],
    );

    const result = await runRowKeySweep(worker.writerPool, keyStore, INVITATION_EMAIL_KEY_SWEEP);
    expect(result.failed).toBe(0);
    expect(result.destroyed).toBeGreaterThanOrEqual(1);

    const { rows } = await owner.query<{ id: string; has_email: boolean }>(
      `SELECT id::text, email_enc IS NOT NULL AND email_dek_id IS NOT NULL AS has_email
         FROM core.invitations WHERE id = ANY ($1::uuid[]) ORDER BY id`,
      [[live, ended, lapsed]],
    );
    expect(Object.fromEntries(rows.map((row) => [row.id, row.has_email]))).toEqual({
      [live]: true,
      [ended]: false,
      [lapsed]: false,
    });
    await expect(
      Promise.resolve().then(() => keyStore.encrypt(`dek:${before[0]!.dek}`, Buffer.from('x'))),
    ).rejects.toThrow('keystore.key_unknown');
  });
});
