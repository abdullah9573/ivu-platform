import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  bullConnection,
  HQ_TENANT_ID,
  loadCallerAccess,
  TenantJobQueue,
  TenantJobWorker,
  UnconfiguredKeyStore,
  withTransactionContext,
  type DatabaseClients,
  type OperationalAlert,
  type TenantJobHandler,
  type TenantSourceRow,
} from '../../platform/index.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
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
import { valkeyInfo } from '../../platform/jobs/testing/valkey-container.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { readPersonEmail } from '../identity/index.js';
import {
  EMAIL_JOB_PRINCIPAL,
  EmailDeliveryJob,
  EmailDeliveryRetryError,
} from './deliveries/application/email-delivery-job.js';
import type {
  NotificationSource,
  NotificationTrigger,
} from './deliveries/domain/notification-trigger.js';
import { purgeExpiredDeliveryKeys } from './deliveries/infrastructure/delivery-key-retention.js';
import { InMemoryEmailSender } from './email/testing/in-memory-email-sender.js';
import {
  EMAIL_TEMPLATES,
  templateContentHash,
  templateKey,
  type EmailTemplateContent,
} from './templates/domain/email-templates.js';
import { PRIVILEGED_REMOVAL_REQUESTED_TRIGGER } from './triggers/application/privileged-removal-requested.js';
import { ROLE_GRANTED_TRIGGER } from './triggers/application/role-granted.js';

// Email notifications against the real database (Milestone 1 task 7; data
// model 2.15; CMS-AWARD-05; database design D3, D9, D10, D14; threat model
// VK-2, TOP-1, TOP-8). The jobs run as app_worker in the event's tenant;
// the sender is the in-memory fake (the Mailpit adapter has its own test).
// scratch_notifications is used only by this file.

const DB = 'scratch_notifications';
const FROM = 'notifications@example.com';

/** A non-mandatory fixture template, so preferences apply. */
const DIGEST: EmailTemplateContent = {
  code: 'fixture.digest',
  versionNo: 1,
  locale: 'en',
  subject: 'Your digest',
  text: 'Hello,\n\n{{count}} things happened.\n',
  variables: ['count'],
};
/** A fixture template whose value comes only at send time (an invitation's token). */
const INVITE: EmailTemplateContent = {
  code: 'fixture.invite',
  versionNo: 1,
  locale: 'en',
  subject: 'You are invited',
  text: 'Your one-time code: {{token}}\n',
  variables: ['token'],
};
const TEMPLATES: Readonly<Record<string, EmailTemplateContent>> = {
  ...EMAIL_TEMPLATES,
  [templateKey(DIGEST.code, 1, 'en')]: DIGEST,
  [templateKey(INVITE.code, 1, 'en')]: INVITE,
};

interface DeliveryState {
  readonly id: string;
  readonly status: string;
  readonly attempts: number;
  readonly provider_ref: string | null;
  readonly last_error_code: string | null;
}

describe('email notifications (M1-7, CMS-AWARD-05)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let owner: pg.Client;
  let seeded: SeededOperator;
  let franchiseA: string;
  let franchiseB: string;
  let alerts: OperationalAlert[];
  let sender: InMemoryEmailSender;
  let job: EmailDeliveryJob;

  /** A staff person of `tenantId` with an approved franchise_admin grant there. */
  async function grantee(tenantId: string): Promise<{
    personId: string;
    email: string;
    grantId: string;
  }> {
    const access = await loadCallerAccess(api.writer, seeded.operator.personId);
    const person = await createFakeStaffPerson(
      api,
      staffContext(seeded.operator.personId, access.tenantIds),
      keyStore,
      tenantId,
      { email: fakeEmail('grantee') },
    );
    const grantId = await bootstrapGrant(DB, {
      tenantId,
      membershipId: person.membershipId,
      roleCode: 'franchise_admin',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return { personId: person.personId, email: person.email, grantId };
  }

  /**
   * One run of a job as TenantJobWorker runs it: load in a transaction
   * scoped to the job's tenant only, refuse a row of another tenant, then
   * the work after that transaction.
   */
  async function runJob<Row extends TenantSourceRow>(
    handler: TenantJobHandler<Row>,
    tenantId: string,
    sourceId: string,
  ): Promise<'refused' | 'done'> {
    const row = await withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      async (tx) => {
        const loaded = await handler.load(tx, sourceId);
        if (loaded === null || loaded.tenantId !== tenantId) return null;
        await handler.handle(tx, loaded, { tenantId, sourceId, correlationId: randomUUID() });
        return loaded;
      },
    );
    if (row === null) return 'refused';
    await handler.afterCommit?.(row, { tenantId, sourceId, correlationId: randomUUID() });
    return 'done';
  }

  /** The deliveries of a subject, read as the worker in the subject's tenant. */
  async function deliveries(tenantId: string, subjectId: string): Promise<DeliveryState[]> {
    return withTransactionContext(
      worker.writer,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      async (tx) =>
        (
          await tx.execute<DeliveryState & Record<string, unknown>>(
            sql`SELECT d.id::text, d.status, d.attempts, d.provider_ref, d.last_error_code
                  FROM notifications.deliveries d
                 WHERE d.tenant_id = ${tenantId}::uuid AND d.subject_id = ${subjectId}::uuid`,
          )
        ).rows,
    );
  }

  /**
   * The lease of a delivery runs out (test-only: the owner moves the time
   * back with the status trigger off, in one transaction of this scratch copy).
   */
  async function expireLease(deliveryId: string): Promise<void> {
    await owner.query('BEGIN');
    await owner.query('ALTER TABLE notifications.deliveries DISABLE TRIGGER check_delivery_change');
    await owner.query(
      `UPDATE notifications.deliveries SET lease_expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    await owner.query('ALTER TABLE notifications.deliveries ENABLE TRIGGER check_delivery_change');
    await owner.query('COMMIT');
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    owner = await connect('app_migrator', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    seeded = await seedOperator(DB, api, keyStore);
    // Test-only owner policies and the fixture templates, in this scratch
    // copy only: the owner backdates keys and leases and reads rows whole.
    await owner.query(`
      CREATE POLICY test_owner_select ON notifications.delivery_keys FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_update ON notifications.delivery_keys FOR UPDATE TO app_migrator
        USING (true) WITH CHECK (true);
      CREATE POLICY test_owner_select ON notifications.deliveries FOR SELECT TO app_migrator
        USING (true);
      CREATE POLICY test_owner_update ON notifications.deliveries FOR UPDATE TO app_migrator
        USING (true) WITH CHECK (true);
      CREATE POLICY test_owner_insert ON notifications.preferences FOR INSERT TO app_migrator
        WITH CHECK (true);`);
    for (const template of [DIGEST, INVITE]) {
      const id = randomUUID();
      await owner.query(
        `INSERT INTO notifications.templates (id, code, channel, topic, mandatory)
         VALUES ($1, $2, 'email', 'fixture_news', false)`,
        [id, template.code],
      );
      await owner.query(
        `INSERT INTO notifications.template_versions (template_id, version_no, locale,
                                                      body_sha256, status)
         VALUES ($1, 1, 'en', $2, 'active')`,
        [id, templateContentHash(template)],
      );
    }
  });

  beforeEach(() => {
    alerts = [];
    sender = new InMemoryEmailSender();
    job = new EmailDeliveryJob({
      db: worker.writer,
      sender,
      keyStore,
      fromAddress: FROM,
      alert: (alert) => alerts.push(alert),
      templates: TEMPLATES,
    });
  });

  afterAll(async () => {
    await owner.end();
    await Promise.all([api.close(), worker.close()]);
  });

  it('a redelivered event sends one email (CMS-AWARD-05)', async () => {
    const person = await grantee(franchiseA);
    const handler = job.handler(ROLE_GRANTED_TRIGGER);

    // The same event handled twice, as after an SQS redelivery that BullMQ
    // no longer remembers: the delivery key holds.
    await runJob(handler, franchiseA, person.grantId);
    await runJob(handler, franchiseA, person.grantId);

    expect(sender.accepted).toHaveLength(1);
    const [message] = sender.accepted;
    expect(message).toMatchObject({
      from: FROM,
      to: person.email,
      subject: 'A role was added to your IVU account',
      templateCode: 'identity.role_granted',
    });
    expect(message!.text).toContain('The role "Franchise administrator"');
    const rows = await deliveries(franchiseA, person.grantId);
    expect(rows).toEqual([
      {
        id: message!.deliveryId,
        status: 'sent',
        attempts: 1,
        provider_ref: message!.providerRef,
        last_error_code: null,
      },
    ]);
  });

  it('stores no personal data and no message body in deliveries', async () => {
    const person = await grantee(franchiseA);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId);

    const { rows } = await owner.query<{ row: string; key: string }>(
      `SELECT to_jsonb(d)::text AS row, to_jsonb(k)::text AS key
         FROM notifications.deliveries d
         JOIN notifications.delivery_keys k ON k.delivery_id = d.id AND k.tenant_id = d.tenant_id
        WHERE d.subject_id = $1`,
      [person.grantId],
    );
    expect(rows).toHaveLength(1);
    for (const text of [rows[0]!.row, rows[0]!.key]) {
      expect(text).not.toContain(person.email);
      expect(text).not.toContain('@');
      expect(text).not.toContain('Sam');
      expect(text).not.toContain('was added');
    }
    // Every column of the module is classified internal: no pii column at all.
    const classes = await owner.query<{ table: string; column: string; class: string | null }>(
      `SELECT c.relname AS table, a.attname AS column,
              substring(pg_catalog.col_description(c.oid, a.attnum) FROM '^class=([a-z_]+)') AS class
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = 'notifications' AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
    );
    expect(classes.rows.length).toBeGreaterThan(30);
    expect(classes.rows.filter((row) => row.class !== 'internal')).toEqual([]);
  });

  it('retries a failed send without a duplicate', async () => {
    const person = await grantee(franchiseA);
    const handler = job.handler(ROLE_GRANTED_TRIGGER);
    sender.failNext('email.throttled');

    await expect(runJob(handler, franchiseA, person.grantId)).rejects.toBeInstanceOf(
      EmailDeliveryRetryError,
    );
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'failed', attempts: 1, provider_ref: null, last_error_code: 'email.throttled' },
    ]);

    await runJob(handler, franchiseA, person.grantId);
    await runJob(handler, franchiseA, person.grantId);

    expect(sender.to(person.email)).toHaveLength(1);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'sent', attempts: 2, last_error_code: null },
    ]);
  });

  it('never retries a message the provider rejects, and alerts once', async () => {
    const person = await grantee(franchiseA);
    const handler = job.handler(ROLE_GRANTED_TRIGGER);
    sender.failNext('email.rejected');

    await expect(runJob(handler, franchiseA, person.grantId)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    await runJob(handler, franchiseA, person.grantId);

    expect(sender.accepted).toEqual([]);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'rejected', attempts: 1, last_error_code: 'email.rejected' },
    ]);
    expect(alerts.map((alert) => alert.code)).toEqual(['notifications-email-rejected']);
  });

  it('sends nothing for a grant revoked before the job ran', async () => {
    const person = await grantee(franchiseA);
    await asOwnerRole(DB, 'fn_core_grants', (client) =>
      client.query(
        `UPDATE core.role_grants SET status = 'revoked', revoked_at = now(), revoked_by = $2,
                                     revoke_reason = 'example'
          WHERE tenant_id = $1 AND id = $3`,
        [franchiseA, seeded.runbookA.personId, person.grantId],
      ),
    );

    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId);

    expect(sender.accepted).toEqual([]);
    expect(await deliveries(franchiseA, person.grantId)).toEqual([]);
  });

  it('refuses a job whose grant is in another tenant, and never reads its address (TOP-1)', async () => {
    const person = await grantee(franchiseA);

    // A forged or misrouted job for tenant B: the grant is invisible there.
    expect(await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseB, person.grantId)).toBe(
      'refused',
    );
    const address = await withTransactionContext(
      worker.writer,
      { tenantIds: [franchiseB], personId: null, scopeAll: false },
      (tx) => readPersonEmail(tx, keyStore, EMAIL_JOB_PRINCIPAL, person.personId),
    );
    expect(address).toBeUndefined();
    // With no tenant at all the worker sees no person (fail closed).
    const none = await withTransactionContext(
      worker.writer,
      { tenantIds: [], personId: null, scopeAll: false },
      (tx) => readPersonEmail(tx, keyStore, EMAIL_JOB_PRINCIPAL, person.personId),
    );
    expect(none).toBeUndefined();
    expect(sender.accepted).toEqual([]);
  });

  it('keeps deliveries and delivery keys inside their tenant for every login role (TOP-1)', async () => {
    const own = await grantee(franchiseA);
    const other = await grantee(franchiseB);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, own.grantId);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseB, other.grantId);
    const versionId = '29c2a75e-5f0c-43e7-94b7-4f9b80821885';

    const violations = [
      ...(await checkCrossTenantIsolation({
        database: DB,
        table: 'notifications.deliveries',
        tenantColumn: 'tenant_id',
        own: franchiseA,
        other: franchiseB,
        readers: ['app_worker'],
        updateColumn: 'attempts',
        insertProbe: (tenantId) =>
          sql`INSERT INTO notifications.deliveries (tenant_id, template_version_id, channel,
                                                    subject_type, subject_id, status)
              VALUES (${tenantId}::uuid, ${versionId}::uuid, 'email', 'core.role_grant',
                      ${randomUUID()}::uuid, 'pending')`,
      })),
      ...(await checkCrossTenantIsolation({
        database: DB,
        table: 'notifications.delivery_keys',
        tenantColumn: 'tenant_id',
        own: franchiseA,
        other: franchiseB,
        readers: ['app_worker'],
        updateColumn: 'idempotency_key',
        insertProbe: (tenantId) =>
          sql`INSERT INTO notifications.delivery_keys (tenant_id, idempotency_key, delivery_id)
              VALUES (${tenantId}::uuid, ${`fixture:${randomUUID()}`}, ${randomUUID()}::uuid)`,
      })),
    ];

    expect(violations).toEqual([]);
  });

  it('keeps preferences to their person, and lets the worker read them only in a linked tenant', async () => {
    const personA = await grantee(franchiseA);
    const stranger = await registerFakePerson(api, keyStore, fakeEmail('stranger'));
    await withTransactionContext(api.writer, selfContext(personA.personId), (tx) =>
      tx.execute(
        sql`INSERT INTO notifications.preferences (person_id, channel, topic, enabled)
            VALUES (${personA.personId}::uuid, 'email', 'fixture_news', false)`,
      ),
    );
    const visible = async (
      clients: DatabaseClients,
      context: Parameters<typeof withTransactionContext>[1],
    ): Promise<number> =>
      withTransactionContext(clients.writer, context, async (tx) => {
        const result = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM notifications.preferences
               WHERE person_id = ${personA.personId}::uuid`,
        );
        return result.rows[0]!.n;
      });

    expect(await visible(api, selfContext(personA.personId))).toBe(1);
    expect(await visible(api, selfContext(stranger.personId))).toBe(0);
    // A staff scope gives no access to a person's preferences (self only).
    expect(await visible(api, staffContext(seeded.operator.personId, [franchiseA]))).toBe(0);
    expect(
      await visible(worker, { tenantIds: [franchiseA], personId: null, scopeAll: false }),
    ).toBe(1);
    expect(
      await visible(worker, { tenantIds: [franchiseB], personId: null, scopeAll: false }),
    ).toBe(0);
    // Nobody writes another person's preference.
    const forged = await failureOf(
      withTransactionContext(api.writer, selfContext(stranger.personId), (tx) =>
        tx.execute(
          sql`INSERT INTO notifications.preferences (person_id, channel, topic, enabled)
              VALUES (${personA.personId}::uuid, 'email', 'other_topic', true)`,
        ),
      ),
    );
    expect(forged.code).toBe('42501');
    const updated = await withTransactionContext(api.writer, selfContext(stranger.personId), (tx) =>
      tx.execute<{ person_id: string }>(
        sql`UPDATE notifications.preferences SET enabled = true
             WHERE person_id = ${personA.personId}::uuid RETURNING person_id::text`,
      ),
    );
    expect(updated.rows).toEqual([]);
  });

  it('skips a non-mandatory message the person switched off, once and for good', async () => {
    const person = await grantee(franchiseA);
    await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute(
        sql`INSERT INTO notifications.preferences (person_id, channel, topic, enabled)
            VALUES (${person.personId}::uuid, 'email', 'fixture_news', false)`,
      ),
    );
    const digest: NotificationTrigger = {
      ...ROLE_GRANTED_TRIGGER,
      jobName: 'fixture.digest',
      templateCode: DIGEST.code,
      async load(tx, sourceId) {
        const source = await ROLE_GRANTED_TRIGGER.load(tx, sourceId);
        return source === null ? null : { ...source, variables: { count: '3' } };
      },
    };

    await runJob(job.handler(digest), franchiseA, person.grantId);
    // Switching it back on later does not resend the old message.
    await withTransactionContext(api.writer, selfContext(person.personId), (tx) =>
      tx.execute(
        sql`UPDATE notifications.preferences SET enabled = true
             WHERE person_id = ${person.personId}::uuid AND topic = 'fixture_news'`,
      ),
    );
    await runJob(job.handler(digest), franchiseA, person.grantId);
    // The mandatory role notice ignores the preference.
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId);

    expect(sender.accepted.map((message) => message.templateCode)).toEqual([
      'identity.role_granted',
    ]);
    const states = await deliveries(franchiseA, person.grantId);
    expect(states.map((row) => [row.status, row.last_error_code]).sort()).toEqual([
      ['sent', null],
      ['skipped', 'notifications.preference_off'],
    ]);
  });

  it('puts a send-time value (an invitation token) only into the email, never into the database', async () => {
    const person = await grantee(franchiseA);
    const tokens: string[] = [];
    const invite: NotificationTrigger<NotificationSource> = {
      jobName: 'fixture.invite',
      eventTypes: ['fixture.invited'],
      sourceId: (event) => event.aggregateId,
      templateCode: INVITE.code,
      async load(tx, sourceId) {
        const source = await ROLE_GRANTED_TRIGGER.load(tx, sourceId);
        return source === null
          ? null
          : {
              ...source,
              subjectType: 'core.invitation',
              recipient: { kind: 'subject' },
              variables: {},
            };
      },
      prepareSend() {
        const token = `tok-${randomUUID()}`;
        tokens.push(token);
        return Promise.resolve({ address: 'invitee@example.com', variables: { token } });
      },
    };
    sender.failNext('email.unavailable');

    await expect(runJob(job.handler(invite), franchiseA, person.grantId)).rejects.toBeInstanceOf(
      EmailDeliveryRetryError,
    );
    await runJob(job.handler(invite), franchiseA, person.grantId);

    // A new token per attempt; only the delivered one ever left the job.
    expect(tokens).toHaveLength(2);
    expect(sender.accepted).toHaveLength(1);
    expect(sender.accepted[0]).toMatchObject({ to: 'invitee@example.com' });
    expect(sender.accepted[0]!.text).toContain(tokens[1]!);
    const { rows } = await owner.query<{ row: string }>(
      `SELECT to_jsonb(d)::text AS row FROM notifications.deliveries d
        WHERE d.subject_type = 'core.invitation' AND d.subject_id = $1`,
      [person.grantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.row).toContain('"person_id": null');
    for (const token of tokens) expect(rows[0]!.row).not.toContain(token);
    expect(rows[0]!.row).not.toContain('invitee@example.com');
  });

  it('lets only one attempt send while its lease runs, and takes over after it ends', async () => {
    const person = await grantee(franchiseA);
    const handler = job.handler(ROLE_GRANTED_TRIGGER);
    sender.failNext('email.throttled');
    await expect(runJob(handler, franchiseA, person.grantId)).rejects.toThrow();
    const [failed] = await deliveries(franchiseA, person.grantId);
    // A crashed worker: the row stays `sending` with a live lease.
    await owner.query(
      `UPDATE notifications.deliveries SET status = 'sending', attempts = attempts + 1,
                                           lease_expires_at = now() + interval '1 minute'
        WHERE id = $1`,
      [failed!.id],
    );

    await expect(runJob(handler, franchiseA, person.grantId)).rejects.toThrow(
      'notifications.delivery_busy',
    );
    expect(sender.accepted).toEqual([]);

    await expireLease(failed!.id);
    await runJob(handler, franchiseA, person.grantId);

    expect(sender.accepted).toHaveLength(1);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'sent', attempts: 3 },
    ]);
  });

  it("keeps the newer attempt's outcome when an older attempt finishes after losing its lease (S1/D2)", async () => {
    const person = await grantee(franchiseA);
    const handler = job.handler(ROLE_GRANTED_TRIGGER);
    // Attempt 1 is slow inside the provider call; meanwhile its lease runs
    // out and attempt 2 takes over and finishes.
    sender.duringNextSend(async () => {
      const [taken] = await deliveries(franchiseA, person.grantId);
      await expireLease(taken!.id);
      await runJob(handler, franchiseA, person.grantId);
    });

    await runJob(handler, franchiseA, person.grantId);

    // Both reached the provider (the documented residual window), but the
    // record is attempt 2's and attempt 1 changed nothing.
    expect(sender.accepted).toHaveLength(2);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'sent', attempts: 2, provider_ref: sender.accepted[0]!.providerRef },
    ]);
  });

  it('stops without sending when its lease ran out before the send (S1/D2)', async () => {
    const person = await grantee(franchiseA);
    let expired = false;
    const slow: NotificationTrigger = {
      ...ROLE_GRANTED_TRIGGER,
      jobName: 'notifications.fixture-slow',
      async prepareSend() {
        if (!expired) {
          expired = true;
          const [taken] = await deliveries(franchiseA, person.grantId);
          await expireLease(taken!.id);
        }
        return {};
      },
    };

    await expect(runJob(job.handler(slow), franchiseA, person.grantId)).rejects.toThrow(
      'notifications.lease_lost',
    );
    expect(sender.accepted).toEqual([]);
    await runJob(job.handler(slow), franchiseA, person.grantId);

    expect(sender.accepted).toHaveLength(1);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'sent', attempts: 2 },
    ]);
  });

  it('never marks a delivery failed once the provider accepted it, so no second email (D1/N1)', async () => {
    const person = await grantee(franchiseA);
    const broken = new EmailDeliveryJob({
      db: worker.writer,
      sender,
      keyStore,
      fromAddress: FROM,
      alert: (alert) => alerts.push(alert),
      templates: TEMPLATES,
      store: { markSent: () => Promise.reject(new Error('connection lost')) },
    });

    await expect(
      runJob(broken.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId),
    ).rejects.toThrow('notifications.record_sent_failed');
    // The row keeps its lease: a retry now sends nothing.
    await expect(
      runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId),
    ).rejects.toThrow('notifications.delivery_busy');

    expect(sender.accepted).toHaveLength(1);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'sending', attempts: 1, last_error_code: null },
    ]);
  });

  it('fails closed and retries while production has only the placeholder key store (M1-14)', async () => {
    const person = await grantee(franchiseA);
    const placeholder = new EmailDeliveryJob({
      db: worker.writer,
      sender,
      keyStore: new UnconfiguredKeyStore(),
      fromAddress: FROM,
      alert: (alert) => alerts.push(alert),
      templates: TEMPLATES,
    });

    await expect(
      runJob(placeholder.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId),
    ).rejects.toBeInstanceOf(EmailDeliveryRetryError);

    expect(sender.accepted).toEqual([]);
    expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
      { status: 'failed', attempts: 1, last_error_code: 'notifications.key_store_unavailable' },
    ]);
  });

  it('refuses a status step the rules do not allow, for any writer', async () => {
    const person = await grantee(franchiseA);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, person.grantId);
    const [sent] = await deliveries(franchiseA, person.grantId);

    const reopen = await failureOf(
      withTransactionContext(
        worker.writer,
        { tenantIds: [franchiseA], personId: null, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE notifications.deliveries SET status = 'failed', last_error_code = 'email.rejected'
                 WHERE tenant_id = ${franchiseA}::uuid AND id = ${sent!.id}::uuid`,
          ),
      ),
    );
    expect(reopen).toMatchObject({ code: '23514' });
    expect(reopen.message).toContain('notifications.delivery_final');
    // The recipient and subject are not columns the worker may update.
    const retarget = await failureOf(
      withTransactionContext(
        worker.writer,
        { tenantIds: [franchiseA], personId: null, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE notifications.deliveries SET person_id = ${randomUUID()}::uuid
                 WHERE tenant_id = ${franchiseA}::uuid AND id = ${sent!.id}::uuid`,
          ),
      ),
    );
    expect(retarget.code).toBe('42501');
  });

  it('purges delivery keys after 30 days and keeps younger ones', async () => {
    const old = await grantee(franchiseA);
    const young = await grantee(franchiseA);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, old.grantId);
    await runJob(job.handler(ROLE_GRANTED_TRIGGER), franchiseA, young.grantId);
    await owner.query(
      `UPDATE notifications.delivery_keys SET created_at = now() - interval '31 days'
        WHERE idempotency_key LIKE '%' || $1 || '%'`,
      [old.grantId],
    );

    expect(await purgeExpiredDeliveryKeys(worker.writerPool)).toBeGreaterThanOrEqual(1);

    const { rows } = await owner.query<{ key: string }>(
      `SELECT idempotency_key AS key FROM notifications.delivery_keys
        WHERE idempotency_key LIKE '%' || $1 || '%' OR idempotency_key LIKE '%' || $2 || '%'`,
      [old.grantId, young.grantId],
    );
    expect(rows.map((row) => row.key)).toEqual([
      `identity.role_granted:core.role_grant:${young.grantId}:${young.personId}`,
    ]);
  });

  it('keeps the templates in the database equal to the reviewed code', async () => {
    const { rows } = await owner.query<{
      code: string;
      version_no: number;
      locale: string;
      body_sha256: Buffer;
    }>(
      `SELECT t.code, v.version_no, v.locale, v.body_sha256
         FROM notifications.template_versions v
         JOIN notifications.templates t ON t.id = v.template_id
        WHERE t.code NOT LIKE 'fixture.%'`,
    );
    const inDatabase = rows.map((row) => templateKey(row.code, row.version_no, row.locale)).sort();

    expect(inDatabase).toEqual(Object.keys(EMAIL_TEMPLATES).sort());
    for (const row of rows) {
      const template = EMAIL_TEMPLATES[templateKey(row.code, row.version_no, row.locale)]!;
      expect(templateContentHash(template).equals(row.body_sha256)).toBe(true);
    }
  });

  it('sends once through the real tenant job queue: a retry after a failure, then a second job for the same event', async () => {
    const person = await grantee(franchiseA);
    const queue = new TenantJobQueue(
      `notifications-test-${randomUUID().slice(0, 8)}`,
      bullConnection(valkeyInfo()),
      { attempts: 3 },
    );
    const jobWorker = new TenantJobWorker(
      queue,
      bullConnection(valkeyInfo()),
      worker.writer,
      [job.handler(ROLE_GRANTED_TRIGGER) as TenantJobHandler<TenantSourceRow>],
      { concurrency: 1, alert: (alert) => alerts.push(alert) },
    );
    void jobWorker.run();
    try {
      sender.failNext('email.unavailable');
      const eventId = randomUUID();
      const first = await queue.add(
        ROLE_GRANTED_TRIGGER.jobName,
        { tenantId: franchiseA, sourceId: person.grantId },
        { jobId: `${ROLE_GRANTED_TRIGGER.jobName}--${eventId}` },
      );
      // The consumer adds the same event again: BullMQ ignores it.
      const again = await queue.add(
        ROLE_GRANTED_TRIGGER.jobName,
        { tenantId: franchiseA, sourceId: person.grantId },
        { jobId: `${ROLE_GRANTED_TRIGGER.jobName}--${eventId}` },
      );
      expect([first.duplicate, again.duplicate]).toEqual([false, true]);
      await waitFor(
        async () => (await deliveries(franchiseA, person.grantId))[0]?.status === 'sent',
      );
      // An SQS redelivery after BullMQ forgot the job id: a new job, no new email.
      await queue.add(
        ROLE_GRANTED_TRIGGER.jobName,
        { tenantId: franchiseA, sourceId: person.grantId },
        { jobId: `${ROLE_GRANTED_TRIGGER.jobName}--${randomUUID()}` },
      );
      await waitFor(async () => (await queue.queue.getCompletedCount()) >= 2);

      expect(sender.to(person.email)).toHaveLength(1);
      expect(await deliveries(franchiseA, person.grantId)).toMatchObject([
        { status: 'sent', attempts: 2 },
      ]);
    } finally {
      await jobWorker.close();
      await queue.queue.obliterate({ force: true });
      await queue.close();
    }
  });
  it('tells every security auditor once about a requested HQ privileged removal (Milestone 1 task 4)', async () => {
    // Bootstrap holders (seed memberships, no staff link), as on staging.
    async function hqHolder(roleCode: string, label: string) {
      const person = await registerFakePerson(api, keyStore, fakeEmail(label));
      const membershipId = randomUUID();
      await asOwnerRole(DB, 'fn_core_memberships', (client) =>
        client.query(
          `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
           VALUES ($1, $2, $3, 'staff', 'seed', now())`,
          [HQ_TENANT_ID, membershipId, person.personId],
        ),
      );
      const grantId = await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId,
        roleCode,
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
      });
      return { ...person, grantId };
    }
    const auditor = await hqHolder('security_auditor', 'auditor');
    const formerAuditor = await hqHolder('security_auditor', 'former-auditor');
    const target = await hqHolder('registrar', 'registrar');
    const officer = await hqHolder('privacy_officer', 'officer');
    const secondAdmin = await hqHolder('hq_staff_admin', 'second-admin');
    const asCaller = async (personId: string, query: ReturnType<typeof sql>) => {
      const access = await loadCallerAccess(api.writer, personId);
      return withTransactionContext(
        api.writer,
        staffContext(personId, access.tenantIds),
        async (tx) => (await tx.execute<{ id: string }>(query)).rows[0]!.id,
      );
    };
    // A first request about the same person, refused: the second one is
    // flagged with a 7-day count of 2 (review round 2).
    const first = await asCaller(
      seeded.operator.personId,
      sql`SELECT core.request_privileged_removal(${target.personId}::uuid, 'left_hq')::text AS id`,
    );
    await asCaller(
      officer.personId,
      sql`SELECT core.reject_privileged_removal(${first}::uuid)::text AS id`,
    );
    const requestId = await asCaller(
      secondAdmin.personId,
      sql`SELECT core.request_privileged_removal(${target.personId}::uuid, 'left_hq')::text AS id`,
    );
    const alertsOf = await asOwnerRole(
      DB,
      'fn_core_identity',
      async (client) =>
        (
          await client.query<{ id: string; recipient: string }>(
            `SELECT id::text, recipient_person_id::text AS recipient
             FROM core.privileged_removal_alerts WHERE request_id = $1`,
            [requestId],
          )
        ).rows,
    );
    const alertOf = (personId: string) => alertsOf.find((row) => row.recipient === personId)!.id;
    // One auditor loses the role before the job runs: they are not told.
    await asOwnerRole(DB, 'fn_core_grants', (client) =>
      client.query(
        `UPDATE core.role_grants SET status = 'revoked', revoked_at = now(), revoked_by = $2,
                                     revoke_reason = 'test'
          WHERE tenant_id = $1 AND id = $3`,
        [HQ_TENANT_ID, seeded.runbookA.personId, formerAuditor.grantId],
      ),
    );
    const handler = job.handler(PRIVILEGED_REMOVAL_REQUESTED_TRIGGER);

    // Each alert event handled twice (a redelivery): one email per auditor.
    for (const alertId of [alertOf(auditor.personId), alertOf(formerAuditor.personId)]) {
      await runJob(handler, HQ_TENANT_ID, alertId);
      await runJob(handler, HQ_TENANT_ID, alertId);
    }
    // The event is on the HQ tenant: a job in another tenant is refused.
    expect(await runJob(handler, franchiseA, alertOf(auditor.personId))).toBe('refused');

    expect(sender.to(formerAuditor.email)).toHaveLength(0);
    expect(sender.to(auditor.email)).toHaveLength(1);
    const [message] = sender.to(auditor.email);
    expect(message).toMatchObject({
      templateCode: 'identity.privileged_removal_requested',
      subject: 'IVU security notice: removal of an HQ privileged role requested',
    });
    expect(message!.text).toContain(requestId);
    expect(message!.text).toContain(
      'Removal requests naming this person in the last 7 days, this one included: 2.',
    );
    expect(message!.text).toContain(
      'Suspected takeover of a privacy officer or security auditor: no.',
    );
    // Never who is removed or who asked.
    expect(message!.text).not.toContain(target.personId);
    expect(message!.text).not.toContain(target.email);
    expect(message!.text).not.toContain(seeded.operator.personId);
    expect(message!.text).not.toContain(secondAdmin.personId);

    // A suspected takeover of an approver says so (review rounds 2 and 3).
    const thirdAdmin = await hqHolder('hq_staff_admin', 'third-admin');
    const takeover = await asCaller(
      thirdAdmin.personId,
      sql`SELECT core.request_privileged_removal(${officer.personId}::uuid, 'suspected_takeover')::text AS id`,
    );
    const [takeoverAlert] = await asOwnerRole(
      DB,
      'fn_core_identity',
      async (client) =>
        (
          await client.query<{ id: string }>(
            `SELECT id::text FROM core.privileged_removal_alerts
            WHERE request_id = $1 AND recipient_person_id = $2`,
            [takeover, auditor.personId],
          )
        ).rows,
    );
    await runJob(handler, HQ_TENANT_ID, takeoverAlert!.id);
    const takeoverMessage = sender.to(auditor.email).find((sent) => sent.text.includes(takeover));
    expect(takeoverMessage?.text).toContain(
      'Suspected takeover of a privacy officer or security auditor: yes.',
    );
  });
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
