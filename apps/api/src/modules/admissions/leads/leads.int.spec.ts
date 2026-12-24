import { randomUUID } from 'node:crypto';
import type { CreateLeadRequest } from '@ivu/contracts';
import { HttpException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  purgeExpiredIdempotencyKeys,
  withTransactionContext,
  type DatabaseClients,
  type OperationalAlert,
} from '../../../platform/index.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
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
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { publishedCatalogEntry } from '../../../platform/db/testing/catalog-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { forgetCheckAlerts } from './application/check-alerts.js';
import { createInquiry } from './application/create-inquiry.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import {
  checkDuplicateLead,
  createLead,
  decideLeadDispute,
  leadForm,
  listLeadDisputes,
  listLeads,
  readLead,
  readLeadDailyCap,
  setLeadDailyCap,
  stepLead,
  withdrawLeadConsent,
  type LeadCaller,
} from '../index.js';
import { lifecycleReadyFor } from '../../../platform/db/testing/onboarding-fixtures.js';

// Franchise leads and the duplicate-lead check against the migrated
// database (Milestone 1 task 23; SRS OPS-02; FMS-08; threat model PG-12;
// migrations 20261222120100 to 20261222120300): consent recorded with the
// lead, contact data encrypted, the recruitment gate, the status steps, the
// duplicate check that answers only yes or no and a dispute id, its rate
// limits and daily cap, the create-then-check alert, the HQ queue and the
// tenant walls of every new table.

const DB = 'scratch_leads';
/** The fixture notice for contacting leads (refdata/fixtures/privacy.json). */
const LEAD_NOTICE = '019b2a03-0000-7000-8000-000000000202';
/** A fixture notice that does not cover the lead purpose. */
const OTHER_NOTICE = '019b2a03-0000-7000-8000-000000000102';

describe('franchise leads (task 23, OPS-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let officer: FakePerson;
  let franchiseA: string;
  let franchiseB: string;
  let suspended: string;
  let counsellorA: FakePerson;
  let counsellorB: FakePerson;
  let counsellorS: FakePerson;
  let tenantCounter = 0;
  /** Alerts of status steps (the automatic duplicate check). */
  const stepAlerts: OperationalAlert[] = [];

  /** A seed HQ membership with approved grants, as the bootstrap runbook sets up. */
  async function hqHolder(roleCodes: readonly string[]): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    for (const roleCode of roleCodes) {
      await bootstrapGrant(DB, {
        tenantId: HQ_TENANT_ID,
        membershipId,
        roleCode,
        requestedBy: seeded.runbookA.personId,
        approvedBy: seeded.runbookB.personId,
        ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
      });
    }
    return person;
  }

  async function as(person: FakePerson, query: SQL): Promise<Record<string, unknown>[]> {
    const access = await loadCallerAccess(api.writer, person.personId);
    const result = await withTransactionContext(
      api.writer,
      staffContext(person.personId, access.tenantIds),
      (tx) => tx.execute<Record<string, unknown>>(query),
    );
    return result.rows;
  }

  /** A franchise moved to `active` (or `suspended`) through the lifecycle functions. */
  async function newFranchise(status: 'active' | 'suspended'): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
    );
    // Every franchise precondition of contracting and activation (task 21).
    await lifecycleReadyFor(DB, tenantId);
    const steps =
      status === 'active'
        ? ['contracted', 'onboarding', 'active']
        : ['contracted', 'onboarding', 'active', 'suspended'];
    for (const step of steps) {
      const rows = await as(
        directorC,
        sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                          'Example reason text')::text AS id`,
      );
      if (step === 'active') {
        await as(
          directorB,
          sql`SELECT core.approve_tenant_status_change(${rows[0]!.id as string}::uuid)`,
        );
      }
    }
    return tenantId;
  }

  async function counsellor(tenantId: string, label: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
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

  async function callerOf(person: FakePerson): Promise<LeadCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  function idempotency(route: string, body: unknown = {}) {
    return {
      key: randomUUID(),
      route,
      requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
    };
  }

  /** One published catalog entry per franchise, which its leads name (task 22). */
  const entries = new Map<string, Promise<string>>();
  function entryOf(tenantId: string): Promise<string> {
    let entry = entries.get(tenantId);
    if (entry === undefined) {
      entry = publishedCatalogEntry(DB, tenantId);
      entries.set(tenantId, entry);
    }
    return entry;
  }

  function leadBody(
    email: string,
    catalogEntryId: string,
    change: Partial<CreateLeadRequest> = {},
  ): CreateLeadRequest {
    return {
      givenName: 'Example',
      familyName: 'Lead',
      email,
      catalogEntryId,
      campaignSource: 'spring_fair_2027',
      consent: { noticeVersionId: LEAD_NOTICE, method: 'paper' },
      ...change,
    };
  }

  async function addLead(person: FakePerson, tenantId: string, email: string, change = {}) {
    const body = leadBody(email, await entryOf(tenantId), change);
    return createLead(api.writer, keyStore, {
      caller: await callerOf(person),
      tenantId,
      idempotency: idempotency('POST /v1/tenants/{tenantId}/leads', body),
      body,
    });
  }

  async function step(
    person: FakePerson,
    tenantId: string,
    leadId: string,
    to: 'contacted' | 'qualified' | 'lost',
    contactedAt?: string,
  ) {
    const caller = await callerOf(person);
    let contact: { method: 'phone'; contactedAt: string } | undefined;
    if (to === 'contacted') {
      // Evidence just after the lead was added (never before it, never in
      // the future), so the database clock decides nothing in the test.
      const lead = await readLead(api.reader, keyStore, caller, tenantId, leadId).catch(() => null);
      const created = lead === null ? new Date() : new Date(lead.createdAt);
      contact = {
        method: 'phone',
        contactedAt: contactedAt ?? new Date(created.getTime() + 1).toISOString(),
      };
    }
    return stepLead(api.writer, keyStore, (alert) => stepAlerts.push(alert), {
      caller,
      tenantId,
      leadId,
      step: to,
      ...(contact === undefined ? {} : { contact }),
      idempotency: idempotency(`POST /v1/tenants/{tenantId}/leads/{leadId}/${to}`, contact ?? {}),
    });
  }

  async function check(
    person: FakePerson,
    tenantId: string,
    leadId: string,
    alerts: OperationalAlert[] = [],
    now?: () => Date,
  ) {
    return checkDuplicateLead(api.writer, keyStore, (alert) => alerts.push(alert), {
      caller: await callerOf(person),
      tenantId,
      leadId,
      idempotency: idempotency('POST /v1/tenants/{tenantId}/leads/{leadId}/check-duplicate'),
      ...(now === undefined ? {} : { now }),
    });
  }

  /** A lead with first contact recorded, ready for a check. */
  async function contactedLead(person: FakePerson, tenantId: string, email: string) {
    const created = await addLead(person, tenantId, email);
    await step(person, tenantId, created.lead.id, 'contacted');
    return created.lead.id;
  }

  async function httpStatusOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
    try {
      await call;
    } catch (error) {
      if (error instanceof HttpException) {
        const body = error.getResponse() as { code?: unknown };
        return { status: error.getStatus(), code: body.code };
      }
      throw error;
    }
    throw new Error('expected the call to fail');
  }

  async function auditRows(tenantId: string, targetId: string) {
    const { rows } = await sealer.writerPool.query<{
      action: string;
      outcome: string;
      reason_code: string | null;
      details: Buffer | null;
    }>(
      `SELECT action, outcome, reason_code, details FROM audit.events
        WHERE tenant_id = $1 AND target_id = $2 ORDER BY recorded_at, id`,
      [tenantId, targetId],
    );
    return rows;
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    privacyOfficer = await hqHolder(['privacy_officer']);
    directorB = await hqHolder(['franchise_director']);
    directorC = await hqHolder(['franchise_director']);
    officer = await hqHolder(['admissions_officer']);
    franchiseA = await newFranchise('active');
    franchiseB = await newFranchise('active');
    suspended = await newFranchise('suspended');
    counsellorA = await counsellor(franchiseA, 'counsellor-a');
    counsellorB = await counsellor(franchiseB, 'counsellor-b');
    counsellorS = await counsellor(suspended, 'counsellor-s');
  }, 240_000);

  beforeEach(() => {
    // Alerts are deduplicated per process; each test asserts its own.
    forgetCheckAlerts();
  });

  afterAll(async () => {
    await Promise.all([api?.close(), sealer?.close(), worker?.close()]);
  });

  describe('adding a lead', () => {
    it('stores the lead encrypted with its consent event and an audit event without contact data', async () => {
      const email = fakeEmail('lead-new');
      const created = await addLead(counsellorA, franchiseA, email, { phone: '+10000000042' });
      expect(created.outcome.replayed).toBe(false);
      expect(created.lead).toMatchObject({
        displayName: 'Example Lead',
        status: 'new',
        consent: 'given',
        duplicateCheck: 'not_checked',
        disputeId: null,
        phoneMasked: '+10•••••••42',
        allowedActions: ['contacted', 'lost'],
      });
      expect(created.lead.assignedMembershipId).not.toBeNull();

      const consent = await as(
        counsellorA,
        sql`SELECT subject_type, purpose_code, notice_version_id::text AS notice, action, method,
                   captured_by::text AS captured_by
              FROM privacy.consent_events WHERE tenant_id = ${franchiseA}::uuid
               AND subject_id = ${created.lead.id}::uuid`,
      );
      expect(consent).toEqual([
        {
          subject_type: 'lead',
          purpose_code: 'recruitment_contact',
          notice: LEAD_NOTICE,
          action: 'given',
          method: 'paper',
          captured_by: counsellorA.personId,
        },
      ]);

      const raw = await as(
        counsellorA,
        sql`SELECT encode(email_enc, 'escape') AS email, encode(given_name_enc, 'escape') AS name
              FROM admissions.leads WHERE id = ${created.lead.id}::uuid`,
      );
      expect(JSON.stringify(raw)).not.toContain(email);
      expect(JSON.stringify(raw)).not.toContain('Example');

      const audit = await auditRows(franchiseA, created.lead.id);
      expect(audit.map((row) => row.action)).toEqual(['admissions.lead.created']);
      expect(JSON.stringify(audit)).not.toContain(email);
    });

    it('answers a retry with the same key from the stored lead, without a second lead (SRS §19)', async () => {
      const body = leadBody(fakeEmail('lead-retry'), await entryOf(franchiseA));
      const request = {
        caller: await callerOf(counsellorA),
        tenantId: franchiseA,
        idempotency: idempotency('POST /v1/tenants/{tenantId}/leads', body),
        body,
      };
      const first = await createLead(api.writer, keyStore, request);
      const second = await createLead(api.writer, keyStore, request);
      expect(second.outcome.replayed).toBe(true);
      expect(second.lead.id).toBe(first.lead.id);
    });

    it('refuses a lead whose notice does not cover contacting leads, and stores nothing', async () => {
      const email = fakeEmail('lead-bad-notice');
      const countLeads = async () =>
        as(
          counsellorA,
          sql`SELECT count(*)::int AS n FROM admissions.leads WHERE tenant_id = ${franchiseA}::uuid`,
        );
      const before = await countLeads();
      const refused = await httpStatusOf(
        addLead(counsellorA, franchiseA, email, {
          consent: { noticeVersionId: OTHER_NOTICE, method: 'web' },
        }),
      );
      expect(refused).toEqual({ status: 422, code: 'admissions.consent_notice_invalid' });
      expect(await countLeads()).toEqual(before);
      const count = await as(
        counsellorA,
        sql`SELECT count(*)::int AS n FROM privacy.consent_events
             WHERE tenant_id = ${franchiseA}::uuid AND notice_version_id = ${OTHER_NOTICE}::uuid`,
      );
      expect(count).toEqual([{ n: 0 }]);
    });

    it('refuses, in the database too, a lead consent under another purpose or notice', async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('lead-purpose'));
      for (const [purpose, notice] of [
        ['marketing', OTHER_NOTICE],
        ['recruitment_contact', OTHER_NOTICE],
      ] as const) {
        const failure = await failureOf(
          as(
            counsellorA,
            sql`INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id,
                                                    purpose_code, notice_version_id, action, method)
                VALUES (${franchiseA}::uuid, 'lead', ${lead.id}::uuid, ${purpose},
                        ${notice}::uuid, 'given', 'web')`,
          ),
        );
        expect({ purpose, code: failure.code }).toEqual({ purpose, code: '23514' });
      }
    });

    it('refuses a new lead while the franchise may not recruit (FMS-08)', async () => {
      expect(await httpStatusOf(addLead(counsellorS, suspended, fakeEmail('lead-s')))).toEqual({
        status: 409,
        code: 'admissions.recruitment_closed',
      });
    });

    it('refuses a second open lead with the same email in one franchise', async () => {
      const email = fakeEmail('lead-twice');
      await addLead(counsellorA, franchiseA, email);
      expect(await httpStatusOf(addLead(counsellorA, franchiseA, email.toUpperCase()))).toEqual({
        status: 409,
        code: 'admissions.lead_exists',
      });
    });

    it("gives leads blind indexes that never equal a person's (D14)", async () => {
      const email = fakeEmail('lead-person');
      const person = await registerFakePerson(api, keyStore, email);
      const created = await addLead(counsellorA, franchiseA, email);
      const personIndex = await keyStore.blindIndex('email', email);
      const rows = await as(
        counsellorA,
        sql`SELECT email_hmac FROM admissions.leads WHERE id = ${created.lead.id}::uuid`,
      );
      expect((rows[0]!.email_hmac as Buffer).equals(personIndex.hmac)).toBe(false);
      expect(person.personId).toBeDefined();
    });

    it("lists only the franchise's own leads, newest first, in keyset pages", async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-list');
      const first = await addLead(person, tenant, fakeEmail('list-1'));
      const second = await addLead(person, tenant, fakeEmail('list-2'));
      await addLead(counsellorB, franchiseB, fakeEmail('list-other'));
      const caller = await callerOf(person);
      const page = await listLeads(api.reader, keyStore, caller, tenant, { limit: 1 });
      expect(page.items.map((lead) => lead.id)).toEqual([second.lead.id]);
      expect(page.nextCursor).not.toBeNull();
      const rest = await listLeads(api.reader, keyStore, caller, tenant, {
        limit: 10,
        beforeId: second.lead.id,
      });
      expect(rest.items.map((lead) => lead.id)).toEqual([first.lead.id]);
      expect(rest.nextCursor).toBeNull();
    });

    it('refuses a lead that names no published entry of the franchise (task 22, D9)', async () => {
      const otherFranchise = await entryOf(franchiseB);
      for (const catalogEntryId of [randomUUID(), otherFranchise]) {
        expect(
          await httpStatusOf(
            addLead(counsellorA, franchiseA, fakeEmail('lead-entry'), { catalogEntryId }),
          ),
        ).toEqual({ status: 422, code: 'admissions.catalog_entry_unknown' });
      }
    });

    it('offers the published lead notice and the published catalog entries on the form', async () => {
      const entry = await entryOf(franchiseA);
      const form = await leadForm(api.reader, await callerOf(counsellorA), franchiseA);
      expect(form.catalogEntries).toContainEqual({
        id: entry,
        title: 'Example Certificate in Digital Skills (pilot placeholder)',
      });
      expect(form.notice).toMatchObject({
        noticeVersionId: LEAD_NOTICE,
        purposeCode: 'recruitment_contact',
        versionNo: 1,
      });
    });
  });

  describe('status steps', () => {
    it('records first contact, then qualifies; refuses skipped and closed steps', async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('lead-steps'));
      expect(await httpStatusOf(step(counsellorA, franchiseA, lead.id, 'qualified'))).toEqual({
        status: 409,
        code: 'admissions.lead_status_invalid',
      });
      const contacted = await step(counsellorA, franchiseA, lead.id, 'contacted');
      expect(contacted.lead.status).toBe('contacted');
      expect(contacted.lead.firstContactAt).not.toBeNull();
      expect(contacted.lead.allowedActions).toEqual(['qualified', 'lost', 'check-duplicate']);
      expect((await step(counsellorA, franchiseA, lead.id, 'qualified')).lead.status).toBe(
        'qualified',
      );
      expect((await step(counsellorA, franchiseA, lead.id, 'lost')).lead.status).toBe('lost');
      expect(await httpStatusOf(step(counsellorA, franchiseA, lead.id, 'contacted'))).toEqual({
        status: 409,
        code: 'admissions.lead_status_invalid',
      });
      const history = await as(
        counsellorA,
        sql`SELECT from_status, to_status, actor_id::text AS actor FROM admissions.status_history
             WHERE tenant_id = ${franchiseA}::uuid AND entity_id = ${lead.id}::uuid
             ORDER BY effective_at, id`,
      );
      expect(history).toEqual([
        { from_status: null, to_status: 'new', actor: counsellorA.personId },
        { from_status: 'new', to_status: 'contacted', actor: counsellorA.personId },
        { from_status: 'contacted', to_status: 'qualified', actor: counsellorA.personId },
        { from_status: 'qualified', to_status: 'lost', actor: counsellorA.personId },
      ]);
    });

    it('refuses a direct write of a dispute status or of first-contact evidence by app_api', async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('lead-wall'));
      await step(counsellorA, franchiseA, lead.id, 'contacted');
      for (const statement of [
        sql`UPDATE admissions.leads SET status = 'new' WHERE id = ${lead.id}::uuid`,
        sql`UPDATE admissions.leads SET status = 'converted' WHERE id = ${lead.id}::uuid`,
        sql`UPDATE admissions.leads SET first_contact_at = now() WHERE id = ${lead.id}::uuid`,
      ]) {
        const failure = await failureOf(as(counsellorA, statement));
        expect(['23514', '42501']).toContain(failure.code);
      }
    });
  });

  describe('consent withdrawal (task 46 follow-up, OPS-02)', () => {
    async function withdraw(person: FakePerson, tenantId: string, leadId: string) {
      const body = { method: 'recorded_verbal' as const };
      return withdrawLeadConsent(api.writer, keyStore, {
        caller: await callerOf(person),
        tenantId,
        leadId,
        idempotency: idempotency(
          'POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal',
          body,
        ),
        body,
      });
    }

    it('records the withdrawal as a new event, closes the lead and stops contact and checks', async () => {
      const leadId = await contactedLead(counsellorA, franchiseA, fakeEmail('lead-withdraw'));
      const withdrawn = await withdraw(counsellorA, franchiseA, leadId);
      expect(withdrawn.lead).toMatchObject({ status: 'lost', consent: 'withdrawn' });
      expect(withdrawn.lead.allowedActions).toEqual([]);
      const events = await as(
        counsellorA,
        sql`SELECT action, captured_by::text AS captured_by FROM privacy.consent_events
             WHERE tenant_id = ${franchiseA}::uuid AND subject_id = ${leadId}::uuid
             ORDER BY occurred_at, id`,
      );
      expect(events.map((event) => event['action'])).toEqual(['given', 'withdrawn']);
      expect(events[1]!['captured_by']).toBe(counsellorA.personId);
      // No more contact steps and no duplicate check for this lead.
      expect(await httpStatusOf(step(counsellorA, franchiseA, leadId, 'qualified'))).toMatchObject({
        status: 409,
      });
      expect(await httpStatusOf(check(counsellorA, franchiseA, leadId))).toEqual({
        status: 409,
        code: 'admissions.lead_not_checkable',
      });
      // A second withdrawal is refused; the audit holds codes only.
      expect(await httpStatusOf(withdraw(counsellorA, franchiseA, leadId))).toEqual({
        status: 409,
        code: 'admissions.consent_already_withdrawn',
      });
      const audit = await auditRows(franchiseA, leadId);
      expect(audit.map((row) => row.action)).toContain('admissions.lead.consent_withdrawn');
    });

    it("refuses another franchise's lead as not found (API-2)", async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('lead-withdraw-other'));
      expect(await httpStatusOf(withdraw(counsellorB, franchiseB, lead.id))).toMatchObject({
        status: 404,
      });
    });
  });

  describe('the duplicate check (OPS-02, PG-12)', () => {
    // Fresh franchises for this group, so the per-minute check limit of
    // one franchise is not shared with the other groups' checks.
    beforeAll(async () => {
      franchiseA = await newFranchise('active');
      franchiseB = await newFranchise('active');
      counsellorA = await counsellor(franchiseA, 'counsellor-a2');
      counsellorB = await counsellor(franchiseB, 'counsellor-b2');
    }, 120_000);

    it('refuses a check before first contact is recorded', async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('lead-early'));
      expect(await httpStatusOf(check(counsellorA, franchiseA, lead.id))).toEqual({
        status: 409,
        code: 'admissions.lead_not_checkable',
      });
    });

    it('answers none when no other franchise has the person', async () => {
      const leadId = await contactedLead(counsellorA, franchiseA, fakeEmail('lead-unique'));
      const checked = await check(
        counsellorA,
        franchiseA,
        leadId,
        [],
        () => new Date(Date.now() + 3_600_000),
      );
      expect(checked.lead).toMatchObject({
        duplicateCheck: 'none',
        disputeId: null,
        status: 'contacted',
      });
    });

    it('flags a duplicate on both sides with the same reference only, and changes neither lead', async () => {
      const email = fakeEmail('lead-shared');
      const otherId = await contactedLead(counsellorB, franchiseB, email);
      const leadId = await contactedLead(counsellorA, franchiseA, email);
      const checked = await check(counsellorA, franchiseA, leadId);

      expect(checked.lead.duplicateCheck).toBe('duplicate');
      expect(checked.lead.status).toBe('contacted');
      expect(checked.lead.disputeId).not.toBeNull();
      const answer = JSON.stringify(checked.lead);
      expect(answer).not.toContain(franchiseB);
      expect(answer).not.toContain(otherId);
      expect(answer).not.toContain(email);

      const other = await readLead(
        api.reader,
        keyStore,
        await callerOf(counsellorB),
        franchiseB,
        otherId,
      );
      // The other franchise sees the same yes and reference, and nothing else.
      expect(other).toMatchObject({
        status: 'contacted',
        duplicateCheck: 'duplicate',
        disputeId: checked.lead.disputeId,
      });
      expect(JSON.stringify(other)).not.toContain(franchiseA);
      expect(JSON.stringify(other)).not.toContain(leadId);
      // A check from the other side finds the same dispute, not a new one.
      const back = await check(counsellorB, franchiseB, otherId);
      expect(back.lead.disputeId).toBe(checked.lead.disputeId);

      // The franchise never reads the HQ queue; HQ sees the pair by IDs.
      expect(await as(counsellorA, sql`SELECT id FROM admissions.lead_disputes`)).toEqual([]);
      const queue = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'open',
      });
      expect(queue.items).toContainEqual(
        expect.objectContaining({
          id: checked.lead.disputeId,
          leadTenantId: franchiseA,
          leadId,
          otherTenantId: franchiseB,
          otherLeadId: otherId,
          status: 'open',
        }),
      );
      const audit = await auditRows(franchiseA, leadId);
      expect(audit.map((row) => [row.action, row.reason_code])).toContainEqual([
        'admissions.lead.duplicate_checked',
        'duplicate',
      ]);
    });

    it('matches on the phone number too', async () => {
      const other = await addLead(counsellorB, franchiseB, fakeEmail('phone-b'), {
        phone: '+10000000077',
      });
      await step(counsellorB, franchiseB, other.lead.id, 'contacted');
      const created = await addLead(counsellorA, franchiseA, fakeEmail('phone-a'), {
        phone: '+10000000077',
      });
      await step(counsellorA, franchiseA, created.lead.id, 'contacted');
      expect((await check(counsellorA, franchiseA, created.lead.id)).lead.duplicateCheck).toBe(
        'duplicate',
      );
    });

    it("refuses another tenant's lead id as not found (API-2)", async () => {
      const otherId = await contactedLead(counsellorB, franchiseB, fakeEmail('lead-b-only'));
      expect(await httpStatusOf(check(counsellorA, franchiseA, otherId))).toEqual({
        status: 404,
        code: undefined,
      });
      const failure = await failureOf(
        as(counsellorA, sql`SELECT * FROM admissions.check_duplicate_lead(${otherId}::uuid, NULL)`),
      );
      expect(failure.message).toContain('admissions.lead_not_found');
    });

    it('raises the create-then-check alert for a check minutes after creation', async () => {
      const email = fakeEmail('lead-fast');
      const leadId = await contactedLead(counsellorA, franchiseA, email);
      const alerts: OperationalAlert[] = [];
      await check(counsellorA, franchiseA, leadId, alerts);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ source: 'admissions', code: 'lead-create-then-check' });
      expect(JSON.stringify(alerts)).not.toContain(email);
    });

    it('refuses a fourth check of one lead in a day with the rate-limit code, and audits it', async () => {
      // The contacted step ran the first check automatically.
      const leadId = await contactedLead(counsellorA, franchiseA, fakeEmail('lead-limit'));
      for (let i = 0; i < 2; i += 1) await check(counsellorA, franchiseA, leadId);
      const alerts: OperationalAlert[] = [];
      expect(await httpStatusOf(check(counsellorA, franchiseA, leadId, alerts))).toEqual({
        status: 429,
        code: 'admissions.duplicate_check_rate_limited',
      });
      expect(alerts.map((alert) => alert.code)).toEqual(['lead-duplicate-check-refused']);
      const audit = await auditRows(franchiseA, leadId);
      expect(audit.at(-1)).toMatchObject({
        action: 'admissions.lead.duplicate_check_refused',
        outcome: 'denied',
        reason_code: 'duplicate_check_rate_limited',
      });
    });

    it('lets exactly 20 checks of one tenant in a minute through when they run at once (advisory key 11)', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-race');
      const leads: string[] = [];
      // 10 contacted steps run 10 automatic checks; 20 more checks run at
      // once, 2 per lead (within 3 per lead), so exactly 10 fit the minute.
      for (let i = 0; i < 10; i += 1) {
        leads.push(await contactedLead(person, tenant, fakeEmail(`race-${i}`)));
      }
      const calls = Array.from({ length: 20 }, (_, i) =>
        check(person, tenant, leads[i % 10]!).then(
          () => 'ok',
          (error: unknown) => (error instanceof HttpException ? error.getStatus() : 'error'),
        ),
      );
      const results = await Promise.all(calls);
      expect(results.filter((result) => result === 'ok')).toHaveLength(10);
      expect(results.filter((result) => result === 429)).toHaveLength(10);
    });

    it('runs the duplicate check automatically when a lead is marked contacted', async () => {
      const email = fakeEmail('lead-auto');
      await contactedLead(counsellorB, franchiseB, email);
      const { lead } = await addLead(counsellorA, franchiseA, email);
      const contacted = await step(counsellorA, franchiseA, lead.id, 'contacted');
      expect(contacted.lead).toMatchObject({ status: 'contacted', duplicateCheck: 'duplicate' });
      expect(contacted.lead.disputeId).not.toBeNull();
      const audit = await auditRows(franchiseA, lead.id);
      expect(audit.map((row) => [row.action, row.reason_code])).toContainEqual([
        'admissions.lead.duplicate_checked',
        'duplicate',
      ]);
    });

    it('refuses new leads past the default daily cap of a franchise (500)', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-cap');
      const envelope = sql`'\\x49564501'::bytea || decode(repeat('00', 40), 'hex')`;
      await as(
        person,
        sql`INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source, dek_id,
                                          given_name_enc, family_name_enc, email_enc, email_hmac,
                                          hmac_key_version)
            SELECT ${tenant}::uuid, gen_random_uuid(), 'bulk_test', gen_random_uuid(),
                   ${envelope}, ${envelope}, ${envelope},
                   decode(md5(i::text) || md5('x' || i::text), 'hex'), 1
              FROM generate_series(1, 500) AS i`,
      );
      expect(await httpStatusOf(addLead(person, tenant, fakeEmail('cap-501')))).toEqual({
        status: 429,
        code: 'admissions.lead_daily_cap',
      });
    });

    it("never matches another franchise's lead that nobody has contacted", async () => {
      const email = fakeEmail('lead-placeholder');
      await addLead(counsellorB, franchiseB, email);
      const leadId = await contactedLead(counsellorA, franchiseA, email);
      expect((await check(counsellorA, franchiseA, leadId)).lead.duplicateCheck).toBe('none');
    });

    it('refuses checks past the daily cap of a tenant with its own code', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-daily');
      const seedLead = await contactedLead(person, tenant, fakeEmail('daily-seed'));
      // 100 earlier checks today, outside the one-minute window. Test-only:
      // the table owner adds them through a policy in this scratch database.
      const migrator = await connect('app_migrator', DB);
      try {
        await migrator.query('BEGIN');
        await migrator.query(
          `CREATE POLICY test_backfill ON admissions.duplicate_checks FOR INSERT TO app_migrator
             WITH CHECK (true)`,
        );
        await migrator.query(
          `INSERT INTO admissions.duplicate_checks (tenant_id, lead_id, checked_by, checked_at, result)
           SELECT $1, $2, $3, now() - interval '2 hours', 'none' FROM generate_series(1, 100)`,
          [tenant, seedLead, person.personId],
        );
        await migrator.query('DROP POLICY test_backfill ON admissions.duplicate_checks');
        await migrator.query('COMMIT');
      } finally {
        await migrator.end();
      }
      const leadId = await contactedLead(person, tenant, fakeEmail('daily-new'));
      expect(await httpStatusOf(check(person, tenant, leadId))).toEqual({
        status: 429,
        code: 'admissions.duplicate_check_daily_cap',
      });
    });
  });

  describe('the HQ dispute queue', () => {
    // Fresh franchises for this group, so the per-minute check limit of
    // one franchise is not shared with the other groups' checks.
    beforeAll(async () => {
      franchiseA = await newFranchise('active');
      franchiseB = await newFranchise('active');
      counsellorA = await counsellor(franchiseA, 'counsellor-a2');
      counsellorB = await counsellor(franchiseB, 'counsellor-b2');
    }, 120_000);

    async function disputedPair(label: string) {
      const email = fakeEmail(label);
      const otherId = await contactedLead(counsellorB, franchiseB, email);
      // Marking A's lead contacted runs the check and opens the dispute.
      const { lead } = await addLead(counsellorA, franchiseA, email);
      const contacted = await step(counsellorA, franchiseA, lead.id, 'contacted');
      await step(counsellorA, franchiseA, lead.id, 'qualified');
      return { leadId: lead.id, otherId, disputeId: contacted.lead.disputeId! };
    }

    function decide(
      person: FakePerson,
      disputeId: string,
      decision: 'lead_tenant_keeps' | 'other_tenant_keeps' | 'both_keep',
    ) {
      return callerOf(person).then((caller) =>
        decideLeadDispute(api.writer, {
          caller,
          disputeId,
          decision,
          idempotency: idempotency('POST /v1/lead-disputes/{disputeId}/decision', { decision }),
        }),
      );
    }

    async function statusOf(person: FakePerson, tenantId: string, leadId: string) {
      return (await readLead(api.reader, keyStore, await callerOf(person), tenantId, leadId))
        .status;
    }

    it('gives no priority to the franchise that bulk-flipped its lead to contacted first', async () => {
      const email = fakeEmail('lead-squat');
      // Franchise B adds and marks its lead contacted at once (the squatting
      // pattern); franchise A contacts its own lead later and checks.
      const squatId = await contactedLead(counsellorB, franchiseB, email);
      const leadId = await contactedLead(counsellorA, franchiseA, email);
      const checked = await check(counsellorA, franchiseA, leadId);
      expect(checked.lead.duplicateCheck).toBe('duplicate');
      // Neither lead changes: HQ decides, not the order of contact or check.
      expect(await statusOf(counsellorA, franchiseA, leadId)).toBe('contacted');
      expect(await statusOf(counsellorB, franchiseB, squatId)).toBe('contacted');
      const queue = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'open',
      });
      expect(queue.items.find((item) => item.id === checked.lead.disputeId)).toMatchObject({
        status: 'open',
        decision: null,
      });
    });

    it('closes the other side when one franchise keeps the person, once', async () => {
      const { leadId, otherId, disputeId } = await disputedPair('dispute-keeps');
      const decided = await decide(officer, disputeId, 'lead_tenant_keeps');
      expect(decided.dispute).toMatchObject({
        status: 'decided',
        decision: 'lead_tenant_keeps',
        decidedBy: officer.personId,
      });
      expect(await statusOf(counsellorA, franchiseA, leadId)).toBe('qualified');
      expect(await statusOf(counsellorB, franchiseB, otherId)).toBe('lost');
      // The closed lead's own franchise stream records it (IDs and codes only).
      expect((await auditRows(franchiseB, otherId)).map((row) => row.action)).toContain(
        'admissions.lead.closed_by_dispute',
      );
      expect(await httpStatusOf(decide(officer, disputeId, 'both_keep'))).toEqual({
        status: 409,
        code: 'admissions.dispute_not_open',
      });
    });

    it('closes the checking side when the other franchise keeps the person', async () => {
      const { leadId, otherId, disputeId } = await disputedPair('dispute-other');
      await decide(officer, disputeId, 'other_tenant_keeps');
      expect(await statusOf(counsellorA, franchiseA, leadId)).toBe('lost');
      expect(await statusOf(counsellorB, franchiseB, otherId)).toBe('contacted');
    });

    it('changes neither lead when both keep the person, and a new check keeps the decision', async () => {
      const { leadId, otherId, disputeId } = await disputedPair('dispute-both');
      await decide(officer, disputeId, 'both_keep');
      expect(await statusOf(counsellorA, franchiseA, leadId)).toBe('qualified');
      expect(await statusOf(counsellorB, franchiseB, otherId)).toBe('contacted');
      const again = await check(counsellorA, franchiseA, leadId);
      expect(again.lead).toMatchObject({ duplicateCheck: 'duplicate', disputeId });
    });

    async function linksOf(person: FakePerson, tenantId: string, leadId: string) {
      return as(
        person,
        sql`SELECT dispute_id::text AS id FROM admissions.lead_dispute_links
             WHERE tenant_id = ${tenantId}::uuid AND lead_id = ${leadId}::uuid`,
      );
    }

    it('opens at most 3 disputes per check, queues the rest for HQ and opens them on a later check', async () => {
      const phone = '+10000000555';
      const others: { tenant: string; person: FakePerson }[] = [];
      for (let i = 0; i < 4; i += 1) {
        const tenant = await newFranchise('active');
        const person = await counsellor(tenant, `counsellor-cap-${i}`);
        others.push({ tenant, person });
        const { lead } = await addLead(person, tenant, fakeEmail(`cap-o-${i}`), { phone });
        await step(person, tenant, lead.id, 'contacted');
      }
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-cap-a');
      const { lead } = await addLead(person, tenant, fakeEmail('cap-a'), { phone });
      stepAlerts.length = 0;
      const contacted = await step(person, tenant, lead.id, 'contacted');
      expect(contacted.lead.duplicateCheck).toBe('duplicate');
      // 4 franchises match: 3 disputes open, the 4th is queued for HQ.
      expect(await linksOf(person, tenant, lead.id)).toHaveLength(3);
      expect(stepAlerts.map((alert) => alert.code)).toContain('lead-disputes-capped');
      const queued = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'queued',
      });
      expect(queued.items.filter((item) => item.leadId === lead.id)).toHaveLength(1);
      // A later check opens the queued one: no conflict is lost.
      await check(person, tenant, lead.id);
      expect(await linksOf(person, tenant, lead.id)).toHaveLength(4);
    });

    it('keeps one open dispute per lead and other franchise, without using up the room for others', async () => {
      const email = fakeEmail('cap-pair');
      const phone = '+10000000666';
      const tenantA = await newFranchise('active');
      const personA = await counsellor(tenantA, 'counsellor-pair-a');
      const { lead } = await addLead(personA, tenantA, email, { phone });
      await step(personA, tenantA, lead.id, 'contacted');
      // Franchise O holds the same person twice (by email and by phone).
      const tenantO = await newFranchise('active');
      const personO = await counsellor(tenantO, 'counsellor-pair-o');
      await contactedLead(personO, tenantO, email);
      const second = await addLead(personO, tenantO, fakeEmail('cap-pair-o2'), { phone });
      await step(personO, tenantO, second.lead.id, 'contacted');
      // One open dispute between A's lead and franchise O; the second match is queued.
      expect(await linksOf(personA, tenantA, lead.id)).toHaveLength(1);
      const queued = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'queued',
      });
      expect(
        queued.items.filter((item) => item.otherLeadId === lead.id || item.leadId === lead.id),
      ).toHaveLength(1);
      // Another franchise still gets its own dispute with A's lead.
      const tenantP = await newFranchise('active');
      const personP = await counsellor(tenantP, 'counsellor-pair-p');
      await contactedLead(personP, tenantP, email);
      expect(await linksOf(personA, tenantA, lead.id)).toHaveLength(2);
    });

    it('serialises on every lead of a check, so concurrent checks cannot pass a cap (advisory key 13)', async () => {
      const email = fakeEmail('lock-pair');
      const otherId = await contactedLead(counsellorB, franchiseB, email);
      const { lead } = await addLead(counsellorA, franchiseA, email);
      // Another transaction holds the other lead's lock.
      const holder = await connect('app_migrator', DB);
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(73868513, hashtext($1))', [otherId]);
      let settled = false;
      const contacting = step(counsellorA, franchiseA, lead.id, 'contacted').finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      await holder.end();
      expect((await contacting).lead.duplicateCheck).toBe('duplicate');
    });

    it('opens at most one dispute, without deadlock, when both franchises act on the same person at once', async () => {
      // Repeated, so the contacted steps (row locks, then lead locks) and the
      // foreign-key reads of the dispute links meet in many orders.
      for (let round = 0; round < 5; round += 1) {
        const email = fakeEmail(`race-pair-${round}`);
        const a = await addLead(counsellorA, franchiseA, email);
        const b = await addLead(counsellorB, franchiseB, email);
        await Promise.all([
          step(counsellorA, franchiseA, a.lead.id, 'contacted'),
          step(counsellorB, franchiseB, b.lead.id, 'contacted'),
        ]);
        // Then both franchises check at once.
        await Promise.all([
          check(counsellorA, franchiseA, a.lead.id),
          check(counsellorB, franchiseB, b.lead.id),
        ]);
        const links = await linksOf(counsellorA, franchiseA, a.lead.id);
        expect(links).toHaveLength(1);
        expect(await linksOf(counsellorB, franchiseB, b.lead.id)).toEqual(links);
      }
    });

    async function backfillOpened(tenant: string, count: number): Promise<void> {
      // Test-only: disputes this franchise opened today, added by the table
      // owner through a policy in this scratch database.
      const migrator = await connect('app_migrator', DB);
      try {
        await migrator.query('BEGIN');
        await migrator.query(
          `CREATE POLICY test_backfill ON admissions.lead_disputes FOR INSERT TO app_migrator
             WITH CHECK (true)`,
        );
        await migrator.query(
          `INSERT INTO admissions.lead_disputes (tenant_id, lead_tenant_id, lead_id,
                                                 other_tenant_id, other_lead_id, opened_at,
                                                 opened_by_tenant_id)
           SELECT $1, $2, gen_random_uuid(), $3, gen_random_uuid(), now(), $2
             FROM generate_series(1, $4::int)`,
          [HQ_TENANT_ID, tenant, HQ_TENANT_ID, count],
        );
        await migrator.query('DROP POLICY test_backfill ON admissions.lead_disputes');
        await migrator.query('COMMIT');
      } finally {
        await migrator.end();
      }
    }

    it('charges a promoted dispute to the franchise whose check promotes it', async () => {
      // X has opened 50 disputes today, so its check only queues one.
      const tenantX = await newFranchise('active');
      const personX = await counsellor(tenantX, 'counsellor-x');
      await backfillOpened(tenantX, 50);
      const tenantP = await newFranchise('active');
      const personP = await counsellor(tenantP, 'counsellor-p');
      const email = fakeEmail('promote');
      const pLead = await contactedLead(personP, tenantP, email);
      const xLead = await contactedLead(personX, tenantX, email);
      const before = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'queued',
      });
      const queued = before.items.find((item) => item.leadId === xLead);
      expect(queued).toMatchObject({ otherLeadId: pLead, openedByTenantId: null });
      // P's check opens it and P is charged, not X.
      await check(personP, tenantP, pLead);
      const after = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'open',
      });
      expect(after.items.find((item) => item.id === queued!.id)).toMatchObject({
        status: 'open',
        openedByTenantId: tenantP,
      });

      // A promoter at its own cap leaves the dispute queued.
      const tenantR = await newFranchise('active');
      const personR = await counsellor(tenantR, 'counsellor-r');
      await backfillOpened(tenantR, 50);
      const email2 = fakeEmail('promote-capped');
      const rLead = await contactedLead(personR, tenantR, email2);
      const x2Lead = await contactedLead(personX, tenantX, email2);
      await check(personR, tenantR, rLead);
      const still = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'queued',
      });
      expect(still.items.find((item) => item.leadId === x2Lead)).toMatchObject({
        otherLeadId: rLead,
        status: 'queued',
      });
    });

    it('opens no dispute past 50 new disputes of a franchise in a day, and still answers duplicate', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-queue');
      // 50 earlier disputes today. Test-only: the table owner adds them
      // through a policy in this scratch database.
      const migrator = await connect('app_migrator', DB);
      try {
        await migrator.query('BEGIN');
        await migrator.query(
          `CREATE POLICY test_queue ON admissions.lead_disputes FOR INSERT TO app_migrator
             WITH CHECK (true)`,
        );
        await migrator.query(
          `INSERT INTO admissions.lead_disputes (tenant_id, lead_tenant_id, lead_id,
                                                 other_tenant_id, other_lead_id, opened_at,
                                                 opened_by_tenant_id)
           SELECT $1, $2, gen_random_uuid(), $3, gen_random_uuid(), now(), $2
             FROM generate_series(1, 50)`,
          [HQ_TENANT_ID, tenant, franchiseB],
        );
        await migrator.query('DROP POLICY test_queue ON admissions.lead_disputes');
        await migrator.query('COMMIT');
      } finally {
        await migrator.end();
      }
      const email = fakeEmail('queue-cap');
      await contactedLead(counsellorB, franchiseB, email);
      const { lead } = await addLead(person, tenant, email);
      stepAlerts.length = 0;
      const contacted = await step(person, tenant, lead.id, 'contacted');
      expect(contacted.lead.duplicateCheck).toBe('duplicate');
      expect(await linksOf(person, tenant, lead.id)).toEqual([]);
      expect(stepAlerts.map((alert) => alert.code)).toContain('lead-disputes-capped');
      // The conflict is not lost: HQ sees it as a queued dispute.
      const queued = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'queued',
      });
      expect(queued.items).toContainEqual(
        expect.objectContaining({ leadTenantId: tenant, leadId: lead.id, openedAt: null }),
      );
    });

    it('lets no franchise caller decide or list a dispute', async () => {
      const { disputeId } = await disputedPair('dispute-franchise');
      expect(await httpStatusOf(decide(counsellorA, disputeId, 'lead_tenant_keeps'))).toEqual({
        status: 404,
        code: undefined,
      });
      const failure = await failureOf(
        as(
          counsellorA,
          sql`SELECT admissions.decide_lead_dispute(${disputeId}::uuid, 'lead_tenant_keeps', NULL)`,
        ),
      );
      expect(failure.message).toContain('admissions.dispute_not_found');
    });

    it('needs admissions.lead_dispute.decide in the database, not only HQ scope', async () => {
      // Defense in depth (task 23 security review, migration
      // 20261222141100): an HQ franchise director has HQ in scope but not
      // the permission, and calls the function directly, past the route guard.
      const { leadId, otherId, disputeId } = await disputedPair('dispute-no-permission');
      const decideSql = sql`SELECT admissions.decide_lead_dispute(${disputeId}::uuid,
                                                                  'lead_tenant_keeps', NULL)`;
      const refused = await failureOf(as(directorB, decideSql));
      expect(refused.code).toBe('42501');
      expect(refused.message).toContain('admissions.permission_denied');
      expect(await httpStatusOf(decide(directorB, disputeId, 'lead_tenant_keeps'))).toEqual({
        status: 403,
        code: 'admissions.permission_denied',
      });
      // Nothing changed: the dispute is still open and both leads stay.
      expect(await statusOf(counsellorB, franchiseB, otherId)).toBe('contacted');
      const open = await listLeadDisputes(api.reader, await callerOf(officer), {
        limit: 100,
        status: 'open',
      });
      expect(open.items.find((item) => item.id === disputeId)).toMatchObject({ status: 'open' });

      // The HQ admissions officer holds it and decides the same dispute.
      await as(officer, decideSql);
      expect(await statusOf(counsellorA, franchiseA, leadId)).toBe('qualified');
      expect(await statusOf(counsellorB, franchiseB, otherId)).toBe('lost');

      // A decision is final, even for the functions' own owner role.
      // Test-only: the migrator acts as that NOLOGIN owner in this scratch database.
      const migrator = await connect('app_migrator', DB);
      try {
        await migrator.query('BEGIN');
        await migrator.query('SET LOCAL ROLE fn_admissions_dedupe');
        const changed = await failureOf(
          migrator.query(
            `UPDATE admissions.lead_disputes SET decision = 'both_keep'
              WHERE tenant_id = $1 AND id = $2`,
            [HQ_TENANT_ID, disputeId],
          ),
        );
        expect(changed.message).toContain('admissions.dispute_not_open');
      } finally {
        await migrator.query('ROLLBACK');
        await migrator.end();
      }
    });
  });

  describe('first-contact evidence (PG-12)', () => {
    it('refuses a contact time before the lead existed or in the future', async () => {
      const { lead } = await addLead(counsellorA, franchiseA, fakeEmail('contact-time'));
      const before = new Date(new Date(lead.createdAt).getTime() - 60_000).toISOString();
      const future = new Date(Date.now() + 3_600_000).toISOString();
      for (const contactedAt of [before, future]) {
        expect(
          await httpStatusOf(step(counsellorA, franchiseA, lead.id, 'contacted', contactedAt)),
        ).toEqual({
          status: 422,
          code: 'admissions.contact_evidence_invalid',
        });
      }
      const contacted = await step(counsellorA, franchiseA, lead.id, 'contacted');
      expect(contacted.lead).toMatchObject({ status: 'contacted', firstContactMethod: 'phone' });
    });

    it('refuses more than 30 contacted steps of one tenant in a minute', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-flip');
      const leads: string[] = [];
      for (let i = 0; i < 31; i += 1) {
        leads.push((await addLead(person, tenant, fakeEmail(`flip-${i}`))).lead.id);
      }
      for (const leadId of leads.slice(0, 30)) await step(person, tenant, leadId, 'contacted');
      expect(await httpStatusOf(step(person, tenant, leads[30]!, 'contacted'))).toEqual({
        status: 429,
        code: 'admissions.contact_rate_limited',
      });
    });
  });

  describe('idempotency retention (OBX-6)', () => {
    it('purges expired admissions keys through the worker purge', async () => {
      const key = `expired-${randomUUID()}`;
      // Test-only: the table owner adds an expired key through a policy in
      // this scratch database (app_api cannot set the retention).
      const migrator = await connect('app_migrator', DB);
      try {
        await migrator.query('BEGIN');
        await migrator.query(
          `CREATE POLICY test_expired ON admissions.idempotency_keys FOR INSERT TO app_migrator
             WITH CHECK (true)`,
        );
        await migrator.query(
          `INSERT INTO admissions.idempotency_keys (tenant_id, principal_id, key, route,
                                                    request_hash, status_code, created_at,
                                                    expires_at)
           VALUES ($1, $2, $3, 'POST /v1/tenants/{tenantId}/leads', $4, 201,
                   now() - interval '2 days', now() - interval '1 day')`,
          [franchiseA, counsellorA.personId, key, Buffer.alloc(32)],
        );
        await migrator.query('DROP POLICY test_expired ON admissions.idempotency_keys');
        await migrator.query('COMMIT');
      } finally {
        await migrator.end();
      }
      await purgeExpiredIdempotencyKeys(worker.writerPool);
      const owner = await connect('app_migrator', DB);
      try {
        await owner.query('BEGIN');
        await owner.query(
          `CREATE POLICY test_read ON admissions.idempotency_keys FOR SELECT TO app_migrator
             USING (true)`,
        );
        const { rows } = await owner.query(
          'SELECT 1 FROM admissions.idempotency_keys WHERE key = $1',
          [key],
        );
        await owner.query('ROLLBACK');
        expect(rows).toEqual([]);
      } finally {
        await owner.end();
      }
    });
  });

  describe('per-tenant daily lead limit (task 23b)', () => {
    async function setCap(person: FakePerson, tenantId: string, dailyCap: number, version: number) {
      const body = { dailyCap, version };
      return setLeadDailyCap(api.writer, {
        caller: await callerOf(person),
        tenantId,
        idempotency: idempotency('PUT /v1/tenants/{tenantId}/lead-daily-cap', body),
        body,
      });
    }

    async function leadCount(tenantId: string): Promise<number> {
      const rows = await as(
        directorB,
        sql`SELECT count(*)::int AS n FROM admissions.leads WHERE tenant_id = ${tenantId}::uuid`,
      );
      return rows[0]!.n as number;
    }

    async function tenantAudit(tenantId: string, action: string) {
      const rows = await auditRows(tenantId, tenantId);
      return rows
        .filter((row) => row.action === action)
        .map((row) => ({
          outcome: row.outcome,
          reasonCode: row.reason_code,
          details:
            row.details === null ? null : (JSON.parse(row.details.toString('utf8')) as unknown),
        }));
    }

    it('keeps the default of 500 until HQ sets a limit', async () => {
      const tenant = await newFranchise('active');
      expect(await readLeadDailyCap(api.reader, await callerOf(directorB), tenant)).toEqual({
        tenantId: tenant,
        dailyCap: 500,
        isDefault: true,
        version: 0,
        setBy: null,
        setAt: null,
      });
    });

    it('refuses a tenant at its lower limit while another tenant is not, with one audit event and no lead', async () => {
      const low = await newFranchise('active');
      const other = await newFranchise('active');
      const lowCounsellor = await counsellor(low, 'counsellor-cap-low');
      const otherCounsellor = await counsellor(other, 'counsellor-cap-other');
      await setCap(directorB, low, 2, 0);
      await addLead(lowCounsellor, low, fakeEmail('cap-low-1'));
      await addLead(lowCounsellor, low, fakeEmail('cap-low-2'));
      expect(await httpStatusOf(addLead(lowCounsellor, low, fakeEmail('cap-low-3')))).toEqual({
        status: 429,
        code: 'admissions.lead_daily_cap',
      });
      expect(await leadCount(low)).toBe(2);
      // The refusal: the tenant, the count and the limit; nothing about the lead.
      expect(await tenantAudit(low, 'admissions.lead.create_refused')).toEqual([
        {
          outcome: 'denied',
          reasonCode: 'lead_daily_cap',
          details: { daily_cap: 2, lead_count: 2 },
        },
      ]);
      for (const n of [1, 2, 3]) await addLead(otherCounsellor, other, fakeEmail(`cap-other-${n}`));
      expect(await leadCount(other)).toBe(3);
      expect(await tenantAudit(other, 'admissions.lead.create_refused')).toEqual([]);
    });

    it('applies a changed limit to the next lead and audits the change with the old and new limit and the person', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-cap-change');
      const first = await setCap(directorB, tenant, 1, 0);
      expect(first.cap).toMatchObject({ dailyCap: 1, isDefault: false, version: 1 });
      expect(first.cap.setBy).toBe(directorB.personId);
      await addLead(person, tenant, fakeEmail('cap-change-1'));
      expect((await httpStatusOf(addLead(person, tenant, fakeEmail('cap-change-2')))).status).toBe(
        429,
      );
      const second = await setCap(directorC, tenant, 2, 1);
      expect(second.cap).toMatchObject({ dailyCap: 2, version: 2, setBy: directorC.personId });
      await addLead(person, tenant, fakeEmail('cap-change-2'));
      expect(await leadCount(tenant)).toBe(2);
      expect(await tenantAudit(tenant, 'admissions.lead_daily_cap.changed')).toEqual([
        {
          outcome: 'success',
          reasonCode: null,
          details: { daily_cap: 1, previous_cap: 500, version: 1 },
        },
        {
          outcome: 'success',
          reasonCode: null,
          details: { daily_cap: 2, previous_cap: 1, version: 2 },
        },
      ]);
      const { rows } = await sealer.writerPool.query<{ actor_id: string }>(
        `SELECT actor_id::text FROM audit.events
          WHERE tenant_id = $1 AND action = 'admissions.lead_daily_cap.changed'
          ORDER BY recorded_at, id`,
        [tenant],
      );
      expect(rows.map((row) => row.actor_id)).toEqual([directorB.personId, directorC.personId]);
      // A stale version is refused, and changes nothing.
      expect(await httpStatusOf(setCap(directorB, tenant, 5, 1))).toEqual({
        status: 409,
        code: 'admissions.version_conflict',
      });
      expect((await readLeadDailyCap(api.reader, await callerOf(directorB), tenant)).dailyCap).toBe(
        2,
      );
    });

    it('lets only HQ change a limit, in the API and in the database', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-cap-self');
      // Outside HQ's scope both routes answer 404 (API-2): the franchise's
      // own staff neither read nor change their limit or another's.
      const personCaller = await callerOf(person);
      for (const target of [tenant, franchiseB]) {
        expect(
          (await httpStatusOf(readLeadDailyCap(api.reader, personCaller, target))).status,
        ).toBe(404);
        expect((await httpStatusOf(setCap(person, target, 9000, 0))).status).toBe(404);
      }
      expect((await httpStatusOf(setCap(directorB, HQ_TENANT_ID, 9000, 0))).status).toBe(404);
      // The database refuses the franchise's own staff, an HQ person without
      // the franchise permission, and HQ's own tenant.
      for (const [caller, target] of [
        [person, tenant],
        [officer, tenant],
        [directorB, HQ_TENANT_ID],
      ] as const) {
        const failure = await failureOf(
          as(caller, sql`SELECT * FROM admissions.set_lead_daily_cap(${target}::uuid, 9000, 0)`),
        );
        expect(failure.code).toBe('42501');
      }
      // A value out of range is refused (the contract refuses it first).
      for (const dailyCap of [0, 10_001]) {
        expect(await httpStatusOf(setCap(directorB, tenant, dailyCap, 0))).toEqual({
          status: 422,
          code: 'admissions.lead_cap_invalid',
        });
      }
      // No login role writes the limits directly; history is append-only.
      await setCap(directorB, tenant, 7, 0);
      for (const statement of [
        sql`INSERT INTO admissions.lead_daily_caps (tenant_id, version, daily_cap, previous_cap, set_by)
            VALUES (${tenant}::uuid, 2, 9000, 7, ${directorB.personId}::uuid)`,
        sql`UPDATE admissions.lead_daily_caps SET daily_cap = 9000 WHERE tenant_id = ${tenant}::uuid`,
        sql`DELETE FROM admissions.lead_daily_caps WHERE tenant_id = ${tenant}::uuid`,
      ]) {
        expect((await failureOf(as(directorB, statement))).code).toBe('42501');
      }
      expect((await readLeadDailyCap(api.reader, await callerOf(directorB), tenant)).dailyCap).toBe(
        7,
      );
    });

    it('holds the limit under parallel requests', async () => {
      const tenant = await newFranchise('active');
      const person = await counsellor(tenant, 'counsellor-cap-parallel');
      await setCap(directorB, tenant, 2, 0);
      const results = await Promise.all(
        [1, 2, 3, 4, 5].map((n) =>
          addLead(person, tenant, fakeEmail(`cap-parallel-${n}`)).then(
            () => 201,
            (error: unknown) => (error instanceof HttpException ? error.getStatus() : 500),
          ),
        ),
      );
      expect(results.filter((status) => status === 201)).toHaveLength(2);
      expect(results.filter((status) => status === 429)).toHaveLength(3);
      expect(await leadCount(tenant)).toBe(2);
    });
  });

  describe('tenant walls (TEN-01, TEN-02)', () => {
    // Fresh franchises for this group, so the per-minute check limit of
    // one franchise is not shared with the other groups' checks.
    beforeAll(async () => {
      franchiseA = await newFranchise('active');
      franchiseB = await newFranchise('active');
      counsellorA = await counsellor(franchiseA, 'counsellor-a2');
      counsellorB = await counsellor(franchiseB, 'counsellor-b2');
    }, 120_000);

    it('keeps every login role inside its scope on the lead tables and consent events', async () => {
      // The contacted step runs a check, so every table has rows of A.
      // The same person in both franchises, so a dispute links both leads.
      const email = fakeEmail('wall');
      await contactedLead(counsellorA, franchiseA, email);
      await contactedLead(counsellorB, franchiseB, email);
      // A daily lead limit on both franchises (task 23b).
      for (const tenantId of [franchiseA, franchiseB]) {
        const body = { dailyCap: 500, version: 0 };
        await setLeadDailyCap(api.writer, {
          caller: await callerOf(directorB),
          tenantId,
          idempotency: idempotency('PUT /v1/tenants/{tenantId}/lead-daily-cap', body),
          body,
        });
      }
      for (const table of [
        'admissions.leads',
        'admissions.duplicate_checks',
        'admissions.lead_dispute_links',
        'admissions.status_history',
        'privacy.consent_events',
        'admissions.lead_daily_caps',
      ]) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: franchiseA,
          other: franchiseB,
          updateColumn: table === 'admissions.leads' ? 'status' : 'tenant_id',
          readers: ['app_api'],
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });

    it('keeps the HQ dispute queue away from franchise scopes', async () => {
      const violations = await checkCrossTenantIsolation({
        database: DB,
        table: 'admissions.lead_disputes',
        tenantColumn: 'tenant_id',
        own: franchiseA,
        other: HQ_TENANT_ID,
        updateColumn: 'status',
        readers: [],
      });
      expect(violations).toEqual([]);
    });
  });

  describe('public website inquiries (Milestone 1 task 33, OPS-02)', () => {
    const PUBLIC_WEBSITE = '019b2a00-0000-7000-8000-000000000033';

    function inquiry(email: string, catalogEntryId: string, change: Record<string, unknown> = {}) {
      return {
        givenName: 'Example',
        familyName: 'Inquirer',
        email,
        catalogEntryId,
        consentNoticeVersionId: LEAD_NOTICE,
        ...change,
      };
    }

    async function leadsWith(tenantId: string, email: string) {
      return as(
        directorB,
        sql`SELECT l.id::text, l.status, l.created_by::text, l.campaign_source,
                   l.assigned_membership_id::text
              FROM admissions.leads l
             WHERE l.tenant_id = ${tenantId}::uuid
               AND l.email_hmac = ${(await keyStore.blindIndex('lead_email', email)).hmac}`,
      );
    }

    it('creates one lead with its web consent in the entry\u2019s own tenant, as the public website', async () => {
      const entry = await entryOf(franchiseA);
      const email = fakeEmail('inquiry-new');
      await expect(
        createInquiry(
          api.writer,
          keyStore,
          inquiry(email, entry, { campaignSource: 'spring_open_day' }),
        ),
      ).resolves.toBeUndefined();
      const rows = await leadsWith(franchiseA, email);
      expect(rows).toEqual([
        expect.objectContaining({
          status: 'new',
          created_by: PUBLIC_WEBSITE,
          campaign_source: 'spring_open_day',
          assigned_membership_id: null,
        }),
      ]);
      const leadId = rows[0]!.id as string;
      const consent = await as(
        directorB,
        sql`SELECT c.purpose_code, c.method, c.action, c.captured_by::text
              FROM privacy.consent_events c
             WHERE c.tenant_id = ${franchiseA}::uuid AND c.subject_id = ${leadId}::uuid`,
      );
      expect(consent).toEqual([
        {
          purpose_code: 'recruitment_contact',
          method: 'web',
          action: 'given',
          captured_by: PUBLIC_WEBSITE,
        },
      ]);
      expect((await auditRows(franchiseA, leadId)).map((row) => row.action)).toContain(
        'admissions.lead.created',
      );
      // Never in another franchise: the tenant is the entry's, never the caller's.
      expect(await leadsWith(franchiseB, email)).toEqual([]);
    });

    it('answers a second inquiry for an open lead the same way and changes nothing', async () => {
      const entry = await entryOf(franchiseA);
      const email = fakeEmail('inquiry-duplicate');
      await createInquiry(api.writer, keyStore, inquiry(email, entry));
      await expect(
        createInquiry(api.writer, keyStore, inquiry(email, entry)),
      ).resolves.toBeUndefined();
      expect(await leadsWith(franchiseA, email)).toHaveLength(1);
    });

    it('refuses an unknown entry, a franchise that may not recruit and a stale notice', async () => {
      const email = fakeEmail('inquiry-refused');
      expect(
        await httpStatusOf(createInquiry(api.writer, keyStore, inquiry(email, randomUUID()))),
      ).toEqual({
        status: 404,
        code: undefined,
      });
      expect(
        await httpStatusOf(
          createInquiry(api.writer, keyStore, inquiry(email, await entryOf(suspended))),
        ),
      ).toEqual({ status: 409, code: 'admissions.recruitment_closed' });
      expect(
        await httpStatusOf(
          createInquiry(
            api.writer,
            keyStore,
            inquiry(email, await entryOf(franchiseA), { consentNoticeVersionId: OTHER_NOTICE }),
          ),
        ),
      ).toEqual({ status: 422, code: 'admissions.consent_notice_invalid' });
    });

    it('lets inquiries fill only half of the daily lead limit, keeping room for counsellors', async () => {
      const tenant = await newFranchise('active');
      const body = { dailyCap: 2, version: 0 };
      await setLeadDailyCap(api.writer, {
        caller: await callerOf(directorB),
        tenantId: tenant,
        idempotency: idempotency('PUT /v1/tenants/{tenantId}/lead-daily-cap', body),
        body,
      });
      const entry = await entryOf(tenant);
      await createInquiry(api.writer, keyStore, inquiry(fakeEmail('inquiry-cap-1'), entry));
      expect(
        await httpStatusOf(
          createInquiry(api.writer, keyStore, inquiry(fakeEmail('inquiry-cap-2'), entry)),
        ),
      ).toEqual({ status: 429, code: 'admissions.inquiries_busy' });
      // The refusal is audited (codes only), so a flood is seen.
      expect(
        (await auditRows(tenant, tenant))
          .filter((row) => row.action === 'admissions.inquiry.refused')
          .map((row) => row.reason_code),
      ).toEqual(['inquiry_daily_cap']);
      // The franchise's own counsellors keep the other half.
      const own = await counsellor(tenant, 'counsellor-cap');
      await expect(addLead(own, tenant, fakeEmail('inquiry-cap-staff'))).resolves.toBeDefined();
    });

    it('refuses an inquiry once counsellors have filled the franchise\u2019s limit, and audits it', async () => {
      const tenant = await newFranchise('active');
      const body = { dailyCap: 2, version: 0 };
      await setLeadDailyCap(api.writer, {
        caller: await callerOf(directorB),
        tenantId: tenant,
        idempotency: idempotency('PUT /v1/tenants/{tenantId}/lead-daily-cap', body),
        body,
      });
      const own = await counsellor(tenant, 'counsellor-full');
      await addLead(own, tenant, fakeEmail('inquiry-full-1'));
      await addLead(own, tenant, fakeEmail('inquiry-full-2'));
      expect(
        await httpStatusOf(
          createInquiry(
            api.writer,
            keyStore,
            inquiry(fakeEmail('inquiry-full-3'), await entryOf(tenant)),
          ),
        ),
      ).toEqual({ status: 429, code: 'admissions.inquiries_busy' });
      const refused = (await auditRows(tenant, tenant)).filter(
        (row) => row.action === 'admissions.inquiry.refused',
      );
      expect(refused.map((row) => row.reason_code)).toEqual(['lead_daily_cap']);
      // Codes only: no name, address or count.
      expect(refused.every((row) => row.details === null)).toBe(true);
    });

    it('still refuses an insert without a signed-in person by any other role (both guards)', async () => {
      const entry = await entryOf(franchiseA);
      const failure = (query: SQL) =>
        withTransactionContext(
          api.writer,
          { tenantIds: [franchiseA], personId: null, scopeAll: false },
          (tx) => tx.execute(query),
        ).then(
          () => 'inserted',
          (error: Error) => (error.cause as Error | undefined)?.message ?? error.message,
        );
      const sealedName = Buffer.from(
        (await keyStore.encrypt(`dek:${await keyStore.createDataKey()}`, Buffer.from('Example')))
          .bytes,
      );
      expect(
        await failure(
          sql`INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source, dek_id,
                                            given_name_enc, family_name_enc, email_enc, email_hmac,
                                            hmac_key_version)
              VALUES (${franchiseA}::uuid, ${entry}::uuid, 'website', ${randomUUID()}::uuid,
                      ${sealedName}, ${sealedName}, ${sealedName},
                      ${(await keyStore.blindIndex('lead_email', fakeEmail('inquiry-raw'))).hmac}, 1)`,
        ),
      ).toContain('admissions.lead_needs_person');
      expect(
        await failure(
          sql`INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id, purpose_code,
                                                  notice_version_id, action, method)
              VALUES (${franchiseA}::uuid, 'lead', ${randomUUID()}::uuid, 'recruitment_contact',
                      ${LEAD_NOTICE}::uuid, 'given', 'web')`,
        ),
      ).toContain('privacy.consent_needs_person');
    });
  });
});
