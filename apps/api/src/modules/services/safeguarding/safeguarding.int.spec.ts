import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type OperationalAlert,
} from '../../../platform/index.js';
import { checkCrossTenantIsolation } from '../../../platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  seedTestCountry,
  type FakePerson,
  type SeededOperator,
} from '../../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../../platform/db/roles.js';
import { LocalKeyStore } from '../../../platform/key-store/testing/local-key-store.js';
import { NOTIFICATION_TRIGGERS } from '../../notifications/index.js';
import { placeLegalHold } from '../../privacy/index.js';
import {
  addCaseNote,
  closeCase,
  designateOfficers,
  grantCase,
  listEligibleOfficers,
  listLeadCases,
  listOfficerCases,
  readDesignation,
  readOfficerCase,
  readOwnReport,
  readOwnReportAsApplicant,
  readSafeguardingCaseAlert,
  reportConcern,
  reportConcernAsApplicant,
  type SafeguardingCaller,
} from '../index.js';

// The safeguarding report route against the real database (Milestone 1 task
// 45 "Tests", go-live gate (b); SRS OPS-09, REG-04; migration
// 20261224300500). Every rule is the database's: the definers of the
// separate sensitive role check the permission and the assignment again,
// the guards and CHECKs hold the access rules for any writer.
// scratch_safeguarding is used only by this file.

const DB = 'scratch_safeguarding';

const REPORT_ROUTE = 'POST /v1/tenants/{tenantId}/safeguarding-reports';

function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: 'POST', route, body }),
  };
}

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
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

/**
 * Runs `work` as the separate sensitive role (test-only, like asOwnerRole():
 * past the definers' own checks, still under its policies, CHECKs and guards).
 */
async function asSafeguardingOwner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(MIGRATOR_ROLE, DB);
  try {
    await client.query('BEGIN');
    await client.query('SET ROLE fn_services_safeguarding');
    const result = await work(client);
    await client.query('ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** The notifications trigger of the case alert (the email and in-app job). */
function alertTrigger() {
  const trigger = NOTIFICATION_TRIGGERS.find((candidate) =>
    candidate.eventTypes.includes('services.safeguarding_case.assigned'),
  );
  if (trigger === undefined) throw new Error('the case alert trigger is not registered');
  return trigger;
}

/** The SQLSTATE of a database error, however deep the driver wrapped it. */
function sqlStateOf(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return 'error';
}

describe('the safeguarding report route (Milestone 1 task 45, OPS-09)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const alerts: OperationalAlert[] = [];
  const alert = (raised: OperationalAlert): void => {
    alerts.push(raised);
  };
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let owner: pg.Client;
  let seeded: SeededOperator;
  let franchise: string;
  let otherFranchise: string;
  let reporter: FakePerson;
  let colleague: FakePerson;
  let floodReporter: FakePerson;
  let otherReporter: FakePerson;
  let officer: FakePerson;
  let alternate: FakePerson;
  let thirdOfficer: FakePerson;
  let lead: FakePerson;
  let secondLead: FakePerson;
  let privacyOfficer: FakePerson;

  async function member(tenantId: string, roleCode: string, label: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(label));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    return person;
  }

  async function callerOf(person: FakePerson): Promise<SafeguardingCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function report(
    by: FakePerson,
    options: {
      readonly tenantId?: string;
      readonly subjectPersonId?: string;
      readonly description?: string;
      readonly idempotency?: IdempotencyRequest;
      readonly priority?: 'high' | 'standard';
    } = {},
  ) {
    const body = {
      priority: options.priority ?? ('standard' as const),
      description: options.description ?? 'Example concern about a learner at an example centre.',
      ...(options.subjectPersonId === undefined
        ? {}
        : { subjectPersonId: options.subjectPersonId }),
    };
    return reportConcern(
      api.writer,
      keyStore,
      alert,
      { caller: await callerOf(by), idempotency: options.idempotency ?? idem(REPORT_ROUTE, body) },
      options.tenantId ?? franchise,
      body,
    );
  }

  async function read(by: FakePerson, caseId: string) {
    return readOfficerCase(api.writer, keyStore, await callerOf(by), caseId);
  }

  async function grant(by: FakePerson, caseId: string, personId: string, mode: 'reassign' | 'add') {
    return grantCase(
      api.writer,
      keyStore,
      { caller: await callerOf(by), idempotency: idem('POST /v1/grants', { personId, mode }) },
      caseId,
      { personId, mode },
    );
  }

  async function auditOf(targetId: string) {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.query<{
        tenant_id: string;
        action: string;
        reason_code: string | null;
        actor_id: string | null;
        details: Buffer | null;
        subject_person_id: string | null;
      }>(
        `SELECT tenant_id::text, action, reason_code, actor_id::text, details,
                subject_person_id::text
           FROM audit.events WHERE target_id = $1 ORDER BY occurred_at, id`,
        [targetId],
      );
      return rows;
    } finally {
      await sealer.end();
    }
  }

  async function alertsOf(caseId: string) {
    return asSafeguardingOwner(async (client) => {
      const { rows } = await client.query<{ id: string; recipient: string }>(
        `SELECT id::text, recipient_person_id::text AS recipient FROM services.case_alerts
          WHERE ticket_id = $1 ORDER BY created_at, id`,
        [caseId],
      );
      return rows;
    });
  }

  async function outboxOf(alertIds: readonly string[]) {
    const relay = await connect('app_outbox_relay', DB);
    try {
      const { rows } = await relay.query<{ tenant_id: string; payload: Record<string, unknown> }>(
        `SELECT tenant_id::text, payload FROM core.outbox
          WHERE event_type = 'services.safeguarding_case.assigned'
            AND aggregate_id = ANY ($1::uuid[])`,
        [alertIds],
      );
      return rows;
    } finally {
      await relay.end();
    }
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    owner = await connect(MIGRATOR_ROLE, DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise');
    otherFranchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Other');
    colleague = await member(franchise, 'franchise_admin', 'colleague');
    floodReporter = await member(franchise, 'counsellor', 'flood-reporter');
    otherReporter = await member(otherFranchise, 'counsellor', 'other-reporter');
    officer = await member(HQ_TENANT_ID, 'safeguarding_officer', 'officer');
    alternate = await member(HQ_TENANT_ID, 'safeguarding_officer', 'alternate');
    thirdOfficer = await member(HQ_TENANT_ID, 'safeguarding_officer', 'third-officer');
    lead = await member(HQ_TENANT_ID, 'safeguarding_lead', 'lead');
    secondLead = await member(HQ_TENANT_ID, 'safeguarding_lead', 'second-lead');
    privacyOfficer = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy-officer');
  });

  // Each test reports as a new counsellor, so the per-person limit (5 a
  // day) is only ever reached by the flood test.
  beforeEach(async () => {
    reporter = await member(franchise, 'counsellor', 'reporter');
  });

  afterAll(async () => {
    await owner?.end();
    await worker?.close();
    await api?.close();
  });

  it('keeps a report with no designated officer for a lead, alerts operations, and lets a lead route it', async () => {
    const reported = await report(reporter);
    const caseId = reported.body.id;

    expect(reported.body).toMatchObject({
      tenantId: franchise,
      status: 'open',
      priority: 'standard',
    });
    expect(alerts).toEqual([
      expect.objectContaining({ code: 'safeguarding-case-unassigned', subject: caseId }),
    ]);
    // The alert names the case only.
    expect(JSON.stringify(alerts)).not.toContain(reporter.personId);
    const queue = await listLeadCases(api.writer, await callerOf(lead), { limit: 100 });
    expect(queue.items.find((item) => item.id === caseId)?.assigneePersonIds).toEqual([]);

    await grant(lead, caseId, officer.personId, 'add');
    expect((await read(officer, caseId)).notes[0]?.text).toContain('Example concern');
  });

  it('names the designated officer and the alternate: two current officers, never the lead', async () => {
    const caller = await callerOf(lead);
    const designate = (officerPersonId: string, alternatePersonId: string) =>
      designateOfficers(
        api.writer,
        {
          caller,
          idempotency: idem('POST /v1/safeguarding-designations', {
            officerPersonId,
            alternatePersonId,
          }),
        },
        { officerPersonId, alternatePersonId },
      );

    expect(await problemOf(designate(officer.personId, lead.personId))).toEqual({
      status: 422,
      code: 'services.designation_invalid',
    });
    expect(await problemOf(designate(officer.personId, colleague.personId))).toEqual({
      status: 422,
      code: 'services.designation_invalid',
    });
    // An officer cannot name the officers (no assign permission).
    expect(
      await problemOf(
        designateOfficers(
          api.writer,
          { caller: await callerOf(officer), idempotency: idem('POST /v1/d') },
          { officerPersonId: alternate.personId, alternatePersonId: thirdOfficer.personId },
        ),
      ),
    ).toEqual({ status: 403, code: 'services.permission_denied' });

    const designated = await designate(officer.personId, alternate.personId);
    expect(designated.body.designation).toMatchObject({
      officerPersonId: officer.personId,
      alternatePersonId: alternate.personId,
      designatedBy: lead.personId,
    });
    expect((await readDesignation(api.writer, caller)).designation?.id).toBe(
      designated.body.designation?.id,
    );
  });

  it('sends a report only to the designated officer: another officer, the franchise, HQ staff and the lead get nothing', async () => {
    const reported = await report(reporter, { subjectPersonId: colleague.personId });
    const caseId = reported.body.id;

    const detail = await read(officer, caseId);
    expect(detail).toMatchObject({
      id: caseId,
      tenantId: franchise,
      status: 'open',
      subjectPersonId: colleague.personId,
      reporterPersonId: reporter.personId,
    });
    expect(detail.notes).toEqual([
      expect.objectContaining({
        kind: 'report',
        authorPersonId: null,
        text: 'Example concern about a learner at an example centre.',
      }),
    ]);
    expect(
      (await listOfficerCases(api.writer, await callerOf(officer), { limit: 100 })).items.map(
        (item) => item.id,
      ),
    ).toContain(caseId);

    // Another officer, the alternate (not needed here) and the lead: 404 or 403.
    expect(await problemOf(read(thirdOfficer, caseId))).toEqual({ status: 404, code: undefined });
    expect(await problemOf(read(alternate, caseId))).toEqual({ status: 404, code: undefined });
    expect((await problemOf(read(lead, caseId))).status).toBe(403);
    // HQ staff without the role, and the franchise (not even the HQ scope).
    expect((await problemOf(read(seeded.operator, caseId))).status).toBe(403);
    expect((await problemOf(read(colleague, caseId))).status).toBe(404);
    expect(
      (await listOfficerCases(api.writer, await callerOf(thirdOfficer), { limit: 100 })).items.map(
        (item) => item.id,
      ),
    ).not.toContain(caseId);
    // No login role reads the case tables directly, the franchise included.
    for (const table of ['services.tickets', 'sensitive.case_notes', 'sensitive.case_access']) {
      const failure = await withTransactionContext(
        api.writer,
        { tenantIds: [franchise], personId: colleague.personId, scopeAll: false },
        (tx) => tx.execute(sql.raw(`SELECT 1 FROM ${table}`)),
      ).then(
        () => 'read',
        (error: unknown) => sqlStateOf(error),
      );
      expect({ table, failure }).toEqual({ table, failure: '42501' });
    }
  });

  it('routes a report about the designated officer to the named alternate', async () => {
    const reported = await report(reporter, { subjectPersonId: officer.personId });
    const caseId = reported.body.id;

    expect((await read(alternate, caseId)).subjectPersonId).toBe(officer.personId);
    expect(await problemOf(read(officer, caseId))).toEqual({ status: 404, code: undefined });
    expect((await alertsOf(caseId)).map((row) => row.recipient)).toEqual([alternate.personId]);
    // A lead can never hand the case to its subject.
    expect(await problemOf(grant(lead, caseId, officer.personId, 'add'))).toEqual({
      status: 422,
      code: 'services.assignee_invalid',
    });
  });

  it('refuses a self-grant of case access, from the route and from any writer', async () => {
    const caseId = (await report(reporter)).body.id;

    expect(await problemOf(grant(lead, caseId, lead.personId, 'add'))).toEqual({
      status: 403,
      code: 'services.self_grant',
    });
    // An officer may not assign at all, themself included.
    expect(
      (await problemOf(grant(thirdOfficer, caseId, thirdOfficer.personId, 'add'))).status,
    ).toBe(403);
    // Never to the reporter: the definer compares the assignee's reporter
    // HMAC (here an officer id paired with the reporter's own HMAC).
    const reporterHmac = (
      await keyStore.blindIndex('safeguarding_reporter', reporter.personId.toLowerCase())
    ).hmac;
    const asReporter = await withTransactionContext(
      api.writer,
      { tenantIds: [HQ_TENANT_ID], personId: lead.personId, scopeAll: false },
      (tx) =>
        tx.execute(
          sql`SELECT services.grant_safeguarding_case(${caseId}::uuid, ${thirdOfficer.personId}::uuid,
                                                      'add', ${reporterHmac}::bytea, 1, NULL)`,
        ),
    ).then(
      () => 'granted',
      (error: unknown) => /(services\.[a-z_]+):/.exec(String((error as Error).cause ?? error))?.[1],
    );
    expect(asReporter).toBe('services.assignee_invalid');
    // The CHECK holds for the owner role too: granted_by is never the grantee.
    const raw = await asSafeguardingOwner((client) =>
      client
        .query(
          `INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind,
                                              granted_by, reason_code)
           VALUES ($1, $2, $3, 'assigned', $3, 'additional')`,
          [franchise, caseId, lead.personId],
        )
        .then(
          () => 'inserted',
          (error: unknown) => (error as { code?: string }).code,
        ),
    );
    expect(raw).not.toBe('inserted');
  });

  it('reassigns a case: the old officer loses it, the new one is alerted once; every grant is audited', async () => {
    const caseId = (await report(reporter)).body.id;
    const granted = await grant(lead, caseId, thirdOfficer.personId, 'reassign');

    expect(await problemOf(read(officer, caseId))).toEqual({ status: 404, code: undefined });
    expect((await read(thirdOfficer, caseId)).id).toBe(caseId);
    expect((await alertsOf(caseId)).map((row) => row.recipient)).toEqual([
      officer.personId,
      thirdOfficer.personId,
    ]);
    const queue = await listLeadCases(api.writer, await callerOf(lead), { limit: 100 });
    expect(queue.items.find((item) => item.id === caseId)?.assigneePersonIds).toEqual([
      thirdOfficer.personId,
    ]);
    expect((await auditOf(granted.body.id)).map((row) => [row.action, row.reason_code])).toEqual([
      ['services.safeguarding_case.access_granted', 'reassigned'],
    ]);
    // An assignee already on the case gets the one generic refusal.
    expect(await problemOf(grant(lead, caseId, thirdOfficer.personId, 'add'))).toEqual({
      status: 422,
      code: 'services.assignee_invalid',
    });
  });

  it('lists only eligible officers and refuses every other assignee alike, with a durable audit', async () => {
    const caseId = (await report(reporter, { subjectPersonId: alternate.personId })).body.id;
    const caller = await callerOf(lead);

    // The subject (the alternate) and the assignee (the officer) are left out.
    expect(await listEligibleOfficers(api.writer, keyStore, caller, caseId)).toEqual({
      caseId,
      personIds: [thirdOfficer.personId],
    });
    const refusals = [
      await problemOf(grant(lead, caseId, alternate.personId, 'add')),
      await problemOf(grant(lead, caseId, randomUUID(), 'add')),
      await problemOf(grant(lead, caseId, colleague.personId, 'add')),
    ];
    expect(refusals).toEqual(
      Array.from({ length: 3 }, () => ({ status: 422, code: 'services.assignee_invalid' })),
    );
    // Each refusal survives the grant's rollback, naming the lead and the case only.
    const refused = (await auditOf(caseId)).filter(
      (row) => row.action === 'services.safeguarding_case.assignment_refused',
    );
    expect(refused).toHaveLength(3);
    expect(refused.every((row) => row.actor_id === lead.personId && row.details === null)).toBe(
      true,
    );
    // The list itself is a sensitive read: audited, and limited per lead.
    expect(
      (await auditOf(caseId)).filter(
        (row) => row.action === 'services.safeguarding_case.eligible_officers_read',
      ),
    ).toHaveLength(1);
  });

  it('holds the eligible-officer read limit under parallel requests (30 an hour per lead)', async () => {
    const caseId = (await report(reporter)).body.id;
    const caller = await callerOf(secondLead);
    // The lock (advisory key 36) serialises the count and the insert.
    const results = await Promise.allSettled(
      Array.from({ length: 36 }, () => listEligibleOfficers(api.writer, keyStore, caller, caseId)),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(30);
    const refused = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(refused).toHaveLength(6);
    for (const result of refused) {
      const error = result.reason as HttpException;
      expect(error.getStatus()).toBe(429);
    }
  });

  it("keeps a case about a lead out of that lead's queue and reach; another lead routes it", async () => {
    const caseId = (await report(reporter, { subjectPersonId: lead.personId })).body.id;

    const own = await listLeadCases(api.writer, await callerOf(lead), { limit: 100 });
    expect(own.items.map((item) => item.id)).not.toContain(caseId);
    // The same answer as an unknown case: the refusal does not say who it is about.
    expect(await problemOf(grant(lead, caseId, thirdOfficer.personId, 'add'))).toEqual({
      status: 404,
      code: undefined,
    });
    expect(await problemOf(grant(lead, randomUUID(), thirdOfficer.personId, 'add'))).toEqual({
      status: 404,
      code: undefined,
    });

    const other = await listLeadCases(api.writer, await callerOf(secondLead), { limit: 100 });
    expect(other.items.map((item) => item.id)).toContain(caseId);
    await grant(secondLead, caseId, thirdOfficer.personId, 'add');
    expect((await read(thirdOfficer, caseId)).subjectPersonId).toBe(lead.personId);
  });

  it('refuses a note or a closure by an officer whose grant a reassignment ended', async () => {
    const caseId = (await report(reporter)).body.id;
    const before = await read(officer, caseId);
    await grant(lead, caseId, alternate.personId, 'reassign');
    const caller = await callerOf(officer);

    expect(
      (
        await problemOf(
          addCaseNote(
            api.writer,
            keyStore,
            { caller, idempotency: idem('POST /v1/notes', { text: 'Stale note.' }) },
            caseId,
            'Stale note.',
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await problemOf(
          closeCase(
            api.writer,
            keyStore,
            { caller, idempotency: idem('POST /v1/closure') },
            caseId,
            { outcome: 'no_further_action', rowVersion: before.rowVersion },
          ),
        )
      ).status,
    ).toBe(404);
  });

  it('audits every read on the HQ stream, with codes and IDs only', async () => {
    const caseId = (await report(reporter)).body.id;
    await read(officer, caseId);
    await read(officer, caseId);

    const events = await auditOf(caseId);
    expect(
      events.filter(
        (row) => row.action === 'services.safeguarding_case.read' && row.reason_code === 'officer',
      ),
    ).toHaveLength(2);
    expect(events.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'services.safeguarding_case.reported',
        'services.safeguarding_report.read',
      ]),
    );
    for (const row of events) {
      expect(row.tenant_id).toBe(HQ_TENANT_ID);
      expect(row.subject_person_id).toBeNull();
      // The reporter is never a clear audit column: their own events name
      // no actor and carry the reporter only as an envelope (details).
      expect(row.actor_id).not.toBe(reporter.personId);
      const reporterEvent = [
        'services.safeguarding_case.reported',
        'services.safeguarding_report.read',
      ].includes(row.action);
      expect({ action: row.action, details: row.details !== null }).toEqual({
        action: row.action,
        details: reporterEvent,
      });
    }
  });

  it('shows the reporter only the status of their own report, and never shows the reporter to the subject', async () => {
    const mine = (await report(reporter, { subjectPersonId: colleague.personId })).body;
    const theirs = (await report(otherReporter, { tenantId: otherFranchise })).body;

    expect(
      await readOwnReport(api.writer, keyStore, await callerOf(reporter), franchise, mine.id),
    ).toEqual(mine);
    // Another reporter's case, on another tenant or the same one: not found.
    expect(
      (
        await problemOf(
          readOwnReport(api.writer, keyStore, await callerOf(reporter), otherFranchise, theirs.id),
        )
      ).status,
    ).toBe(404);
    // The subject (a colleague who also may report) cannot open the case as
    // a report of theirs, nor as a case.
    expect(
      (
        await problemOf(
          readOwnReport(api.writer, keyStore, await callerOf(colleague), franchise, mine.id),
        )
      ).status,
    ).toBe(404);
    expect((await problemOf(read(colleague, mine.id))).status).toBe(404);
    // The reporter is never stored in the clear: only an envelope and an HMAC.
    const stored = await asSafeguardingOwner(async (client) => {
      const { rows } = await client.query<{ row: string }>(
        `SELECT row_to_json(n)::text AS row FROM sensitive.case_notes n WHERE n.ticket_id = $1`,
        [mine.id],
      );
      const events = await client.query<{ row: string }>(
        `SELECT row_to_json(e)::text AS row FROM services.ticket_events e WHERE e.ticket_id = $1`,
        [mine.id],
      );
      return [...rows, ...events.rows].map((row) => row.row).join('\n');
    });
    expect(stored).not.toContain(reporter.personId);
    expect(stored).not.toContain('Example concern');
  });

  it('fires the alert once per report with the case id only, and a replay adds nothing', async () => {
    const body = { priority: 'high' as const, description: 'Example concern for the replay.' };
    const idempotency = idem(REPORT_ROUTE, body);
    const first = await report(reporter, { ...body, idempotency });
    const again = await report(reporter, { ...body, idempotency });

    expect(again.outcome.replayed).toBe(true);
    expect(again.body.id).toBe(first.body.id);
    // The idempotency row names a receipt token, never the case (hardening).
    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE services.idempotency_keys NO FORCE ROW LEVEL SECURITY');
      const { rows: keys } = await owner.query<{ resource_type: string; resource_id: string }>(
        `SELECT resource_type, resource_id::text FROM services.idempotency_keys WHERE key = $1`,
        [idempotency.key],
      );
      expect(keys).toHaveLength(1);
      expect(keys[0]!.resource_type).toBe('services.report_receipt');
      expect(keys[0]!.resource_id).not.toBe(first.body.id);
      // No timestamp joins the key to the case: its times are rounded to the hour.
      const { rows: times } = await owner.query<{ blurred: boolean }>(
        `SELECT k.created_at = date_trunc('hour', k.created_at) AS blurred
           FROM services.idempotency_keys k WHERE k.key = $1`,
        [idempotency.key],
      );
      expect(times[0]!.blurred).toBe(true);
    } finally {
      await owner.query('ROLLBACK');
    }
    const rows = await alertsOf(first.body.id);
    expect(rows.map((row) => row.recipient)).toEqual([officer.personId]);
    const events = await outboxOf(rows.map((row) => row.id));
    expect(events).toEqual([{ tenant_id: HQ_TENANT_ID, payload: { alert_id: rows[0]!.id } }]);

    // The email job's source: the case id as the only value.
    const source = await withTransactionContext(
      worker.writer,
      { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
      (tx) => alertTrigger().load(tx, rows[0]!.id),
    );
    expect(source).toMatchObject({
      tenantId: HQ_TENANT_ID,
      recipient: { kind: 'subject', personId: officer.personId },
      active: true,
      variables: { caseId: first.body.id },
    });
    const alertRow = await withTransactionContext(
      worker.writer,
      { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
      (tx) => readSafeguardingCaseAlert(tx, rows[0]!.id),
    );
    expect(alertRow?.recipientCurrent).toBe(true);
  });

  it('refuses a flood from one person and an over-long text', async () => {
    for (let index = 0; index < 5; index += 1) {
      await report(floodReporter, { description: `Example concern number ${index}.` });
    }
    expect(await problemOf(report(floodReporter))).toEqual({
      status: 429,
      code: 'services.safeguarding_report_limit',
    });
    // The refused report does not vanish: operations hear of it (tenant only).
    expect(alerts.at(-1)).toMatchObject({ code: 'safeguarding-report-limit', subject: franchise });
    expect(JSON.stringify(alerts)).not.toContain(floodReporter.personId);
    // An unknown subject and a person unrelated to the tenant get the same
    // refusal, before any case key is made.
    const stranger = await registerFakePerson(api, keyStore, fakeEmail('stranger'));
    const createDataKey = vi.spyOn(keyStore, 'createDataKey');
    for (const subjectPersonId of [randomUUID(), stranger.personId]) {
      expect(await problemOf(report(reporter, { subjectPersonId }))).toEqual({
        status: 422,
        code: 'services.report_invalid',
      });
    }
    expect(createDataKey).not.toHaveBeenCalled();
    createDataKey.mockRestore();
    // Refused attempts count toward the limit: 2 refused + 3 accepted, then 429.
    for (let index = 0; index < 3; index += 1) await report(reporter);
    expect((await problemOf(report(reporter))).status).toBe(429);
    // The database's size cap holds even past the contract's 4000 characters.
    const other = await member(franchise, 'counsellor', 'long-text');
    await expect(report(other, { description: '\u{1F600}'.repeat(6000) })).rejects.toThrow();
  });

  it('accepts every high-priority report past the limit, flags it and alerts the officer once', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    const alertsBefore = alerts.length;
    const urgent = [];
    for (let index = 0; index < 10; index += 1) {
      urgent.push((await report(reporter, { priority: 'high' })).body.id);
    }
    // All stored and routed, all flagged.
    for (const caseId of urgent) expect((await read(officer, caseId)).overLimit).toBe(true);
    // One combined officer alert for the reporter's over-limit run.
    const officerAlerts = (await Promise.all(urgent.map(alertsOf))).flat();
    expect(officerAlerts).toHaveLength(1);
    // Operations hear of the run once, with the tenant only.
    const ops = alerts
      .slice(alertsBefore)
      .filter((raised) => raised.code === 'safeguarding-report-over-limit');
    expect(ops).toHaveLength(1);
    expect(ops.every((raised) => raised.subject === franchise)).toBe(true);
  });

  it('alerts each recipient of an over-limit run once: the alternate, and after an unassigned case', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    const designate = async (officerId: string, alternateId: string) => {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('SET ROLE fn_services_safeguarding');
        await client.query(
          `INSERT INTO services.safeguarding_designations (tenant_id, officer_person_id,
                                                           alternate_person_id, designated_by)
           VALUES ($1, $2, $3, $4)`,
          [HQ_TENANT_ID, officerId, alternateId, lead.personId],
        );
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    };
    const recipients = async (caseId: string) => (await alertsOf(caseId)).map((r) => r.recipient);

    // Neither designated person handles cases: the first over-limit case is unassigned.
    await designate(colleague.personId, otherReporter.personId);
    try {
      const before = alerts.length;
      const unassigned = (await report(reporter, { priority: 'high' })).body.id;
      expect(await recipients(unassigned)).toEqual([]);
      // A second unassigned over-limit case raises no further unassigned alert.
      await report(reporter, { priority: 'high' });
      expect(
        alerts.slice(before).filter((raised) => raised.code === 'safeguarding-case-unassigned'),
      ).toHaveLength(1);
    } finally {
      await designate(officer.personId, alternate.personId);
    }
    // The next one still reaches the officer, and one about the officer the alternate.
    const toOfficer = (await report(reporter, { priority: 'high' })).body.id;
    expect(await recipients(toOfficer)).toEqual([officer.personId]);
    const aboutOfficer = (
      await report(reporter, { priority: 'high', subjectPersonId: officer.personId })
    ).body.id;
    expect(await recipients(aboutOfficer)).toEqual([alternate.personId]);
    // A further one to the officer adds no message: they were told already.
    const again = (await report(reporter, { priority: 'high' })).body.id;
    expect(await recipients(again)).toEqual([]);
    expect((await read(officer, again)).overLimit).toBe(true);
  });

  it('past the limit never refuses a high-priority report for its subject: an unrelated one is kept unverified', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    const stranger = await registerFakePerson(api, keyStore, fakeEmail('unrelated-subject'));
    const unrelated = await report(reporter, {
      priority: 'high',
      subjectPersonId: stranger.personId,
    });
    const related = await report(reporter, {
      priority: 'high',
      subjectPersonId: colleague.personId,
    });
    // The same answer whether or not the person is related: no probe.
    expect(Object.keys(unrelated.body).sort()).toEqual(Object.keys(related.body).sort());
    expect(unrelated.body.status).toBe('open');
    const unrelatedCase = await read(officer, unrelated.body.id);
    expect(unrelatedCase).toMatchObject({
      subjectPersonId: null,
      unverifiedSubjectPersonId: stranger.personId,
    });
    expect(await read(officer, related.body.id)).toMatchObject({
      subjectPersonId: colleague.personId,
      unverifiedSubjectPersonId: null,
    });
  });

  it('after 20 unrelated-subject attempts a day stops checking subjects: same answer for anyone named', async () => {
    const stranger = await registerFakePerson(api, keyStore, fakeEmail('probe-subject'));
    const outcomes: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      outcomes.push(
        await report(reporter, { priority: 'high', subjectPersonId: stranger.personId }).then(
          () => 201,
          (error: HttpException) => error.getStatus(),
        ),
      );
    }
    // Under the limit an unrelated subject is refused (422); past it, kept unverified.
    expect(outcomes.slice(0, 5)).toEqual([422, 422, 422, 422, 422]);
    expect(outcomes.slice(5).every((status) => status === 201)).toBe(true);
    // Past the cap a related and an unrelated subject get the same answer;
    // the related one is still routed, the unrelated one kept unverified.
    const unrelated = await report(reporter, {
      priority: 'high',
      subjectPersonId: stranger.personId,
    });
    const related = await report(reporter, {
      priority: 'high',
      subjectPersonId: colleague.personId,
    });
    expect(Object.keys(unrelated.body).sort()).toEqual(Object.keys(related.body).sort());
    // A related subject is still routed: the case never reaches its subject.
    expect(await read(officer, related.body.id)).toMatchObject({
      subjectPersonId: colleague.personId,
      unverifiedSubjectPersonId: null,
    });
    const aboutOfficer = await report(reporter, {
      priority: 'high',
      subjectPersonId: officer.personId,
    });
    expect(await problemOf(read(officer, aboutOfficer.body.id))).toEqual({
      status: 404,
      code: undefined,
    });
    expect((await read(alternate, aboutOfficer.body.id)).subjectPersonId).toBe(officer.personId);
  });

  it('never gives an unverified subject access to their case, even once they handle cases', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    const later = await registerFakePerson(api, keyStore, fakeEmail('later-officer'));
    const caseId = (await report(reporter, { priority: 'high', subjectPersonId: later.personId }))
      .body.id;
    // The person joins HQ as a safeguarding officer afterwards.
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [HQ_TENANT_ID, membershipId, later.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode: 'safeguarding_officer',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    // The list and the grant agree: the unverified subject is never eligible.
    expect(
      (await listEligibleOfficers(api.writer, keyStore, await callerOf(lead), caseId)).personIds,
    ).not.toContain(later.personId);
    expect(await problemOf(grant(lead, caseId, later.personId, 'add'))).toEqual({
      status: 422,
      code: 'services.assignee_invalid',
    });
  });

  it('keeps a case out of the reach of a lead appointed later who is its unverified subject', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    const laterLead = await registerFakePerson(api, keyStore, fakeEmail('later-lead'));
    const caseId = (
      await report(reporter, { priority: 'high', subjectPersonId: laterLead.personId })
    ).body.id;
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [HQ_TENANT_ID, membershipId, laterLead.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode: 'safeguarding_lead',
      requestedBy: seeded.runbookA.personId,
      approvedBy: seeded.runbookB.personId,
    });
    const caller = await callerOf(laterLead);
    expect(
      (await listLeadCases(api.writer, caller, { limit: 100 })).items.map((item) => item.id),
    ).not.toContain(caseId);
    expect(await problemOf(grant(laterLead, caseId, thirdOfficer.personId, 'add'))).toEqual({
      status: 404,
      code: undefined,
    });
    expect(await problemOf(listEligibleOfficers(api.writer, keyStore, caller, caseId))).toEqual({
      status: 404,
      code: undefined,
    });
    // Another lead still routes it.
    expect(
      (await listLeadCases(api.writer, await callerOf(lead), { limit: 100 })).items.map(
        (item) => item.id,
      ),
    ).toContain(caseId);
  });

  it('never refuses a high-priority report for the limit, but counts and audits it', async () => {
    for (let index = 0; index < 5; index += 1) await report(reporter);
    expect((await problemOf(report(reporter))).status).toBe(429);
    const urgent = await report(reporter, { priority: 'high' });
    expect(urgent.body).toMatchObject({ priority: 'high', status: 'open' });
    expect((await read(officer, urgent.body.id)).id).toBe(urgent.body.id);
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit.events
          WHERE action = 'services.safeguarding_report.over_limit' AND target_tenant_id = $1`,
        [franchise],
      );
      expect(rows[0]!.n).toBeGreaterThanOrEqual(1);
    } finally {
      await sealer.end();
    }
  });

  it('lets a signed-in applicant report to the franchise handling their application', async () => {
    const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
    const write = () => ({
      personId: applicant.personId,
      idempotency: idem('POST /v1/me/safeguarding-reports'),
    });
    const input = { priority: 'standard' as const, description: 'Example applicant concern.' };
    // No live application: nowhere to report to.
    expect(
      (await problemOf(reportConcernAsApplicant(api.writer, keyStore, alert, write(), input)))
        .status,
    ).toBe(404);

    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE admissions.applications DISABLE TRIGGER USER');
      await owner.query('ALTER TABLE admissions.applications NO FORCE ROW LEVEL SECURITY');
      await owner.query(
        `INSERT INTO admissions.applications
           (person_id, catalog_entry_id, intake_id, program_version_id, handling_tenant_id,
            application_number, policy_version_id, policy_accepted_at, answers_dek_id,
            form_answers_enc, status, submitted_at)
         VALUES ($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $2,
                 'A2026-0000045', gen_random_uuid(), now(), gen_random_uuid(),
                 '\\x49564501'::bytea || decode(repeat('00', 28), 'hex'), 'submitted', now())`,
        [applicant.personId, franchise],
      );
      await owner.query('ALTER TABLE admissions.applications ENABLE TRIGGER USER');
      await owner.query('ALTER TABLE admissions.applications FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }

    const firstWrite = write();
    const reported = await reportConcernAsApplicant(api.writer, keyStore, alert, firstWrite, input);
    expect(reported.body).toMatchObject({ tenantId: franchise, status: 'open' });
    expect(
      await readOwnReportAsApplicant(api.writer, keyStore, applicant.personId, reported.body.id),
    ).toEqual(reported.body);
    const detail = await read(officer, reported.body.id);
    expect(detail).toMatchObject({ tenantId: franchise, reporterPersonId: applicant.personId });
    // Rejected later: the applicant still sees their report's status.
    await owner.query('BEGIN');
    await owner.query('ALTER TABLE admissions.applications DISABLE TRIGGER USER');
    await owner.query('ALTER TABLE admissions.applications NO FORCE ROW LEVEL SECURITY');
    await owner.query(
      `UPDATE admissions.applications SET status = 'rejected' WHERE person_id = $1`,
      [applicant.personId],
    );
    await owner.query('ALTER TABLE admissions.applications ENABLE TRIGGER USER');
    await owner.query('ALTER TABLE admissions.applications FORCE ROW LEVEL SECURITY');
    await owner.query('COMMIT');
    expect(
      await readOwnReportAsApplicant(api.writer, keyStore, applicant.personId, reported.body.id),
    ).toEqual(reported.body);
    // A retry of the first report after the change replays it on its first tenant.
    const retried = await reportConcernAsApplicant(api.writer, keyStore, alert, firstWrite, input);
    expect(retried.outcome.replayed).toBe(true);
    expect(retried.body).toEqual(reported.body);
    // Another applicant (or one without the case) never reads it.
    expect(
      (
        await problemOf(
          readOwnReportAsApplicant(api.writer, keyStore, reporter.personId, reported.body.id),
        )
      ).status,
    ).toBe(404);
  });

  describe('reports after an application closes (Milestone 1 task 45b)', () => {
    /** An application written as the table owner, with its closing in the timeline. */
    async function seedApplication(
      person: FakePerson,
      tenantId: string,
      status: 'submitted' | 'rejected' | 'withdrawn' | 'declined',
      closedDaysAgo?: number,
    ): Promise<string> {
      const number = `A2026-${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
      await owner.query('BEGIN');
      try {
        for (const table of ['admissions.applications', 'admissions.status_history']) {
          await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
          await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        }
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO admissions.applications
             (person_id, catalog_entry_id, intake_id, program_version_id, handling_tenant_id,
              application_number, policy_version_id, policy_accepted_at, answers_dek_id,
              form_answers_enc, status, submitted_at)
           VALUES ($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $2, $3,
                   gen_random_uuid(), now(), gen_random_uuid(),
                   '\\x49564501'::bytea || decode(repeat('00', 28), 'hex'), $4,
                   now() - interval '200 days')
           RETURNING id::text`,
          [person.personId, tenantId, number, status],
        );
        if (closedDaysAgo !== undefined) {
          await owner.query(
            `INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                                    to_status, effective_at, actor_type)
             VALUES ($1, 'admissions.application', $2, 'under_review', $3,
                     now() - make_interval(days => $4), 'system')`,
            [HQ_TENANT_ID, rows[0]!.id, status, closedDaysAgo],
          );
        }
        for (const table of ['admissions.applications', 'admissions.status_history']) {
          await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
          await owner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        }
        await owner.query('COMMIT');
        return rows[0]!.id;
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
    }

    const input = { priority: 'standard' as const, description: 'Example concern after closing.' };
    const applicantWrite = (person: FakePerson) => ({
      personId: person.personId,
      idempotency: idem('POST /v1/me/safeguarding-reports', input),
    });

    it('lets a rejected, withdrawn or declined applicant report for 90 days, to that franchise', async () => {
      for (const status of ['rejected', 'withdrawn', 'declined'] as const) {
        const applicant = await registerFakePerson(api, keyStore, fakeEmail(`closed-${status}`));
        await seedApplication(applicant, franchise, status, 10);
        const reported = await reportConcernAsApplicant(
          api.writer,
          keyStore,
          alert,
          applicantWrite(applicant),
          input,
        );
        expect(reported.body).toMatchObject({ tenantId: franchise, status: 'open' });
        // It reaches the assigned HQ officer like every case.
        expect((await read(officer, reported.body.id)).reporterPersonId).toBe(applicant.personId);
      }
    });

    it('refuses after 90 days or without any application', async () => {
      const late = await registerFakePerson(api, keyStore, fakeEmail('closed-late'));
      await seedApplication(late, franchise, 'rejected', 91);
      expect(
        (
          await problemOf(
            reportConcernAsApplicant(api.writer, keyStore, alert, applicantWrite(late), input),
          )
        ).status,
      ).toBe(404);
      const none = await registerFakePerson(api, keyStore, fakeEmail('no-application'));
      expect(
        (
          await problemOf(
            reportConcernAsApplicant(api.writer, keyStore, alert, applicantWrite(none), input),
          )
        ).status,
      ).toBe(404);
    });

    it('reports to the live application when there is also a closed one, and a retry adds no case', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('live-and-closed'));
      await seedApplication(applicant, franchise, 'withdrawn', 5);
      await seedApplication(applicant, otherFranchise, 'submitted');
      const write = applicantWrite(applicant);
      const first = await reportConcernAsApplicant(api.writer, keyStore, alert, write, input);
      expect(first.body.tenantId).toBe(otherFranchise);
      const again = await reportConcernAsApplicant(api.writer, keyStore, alert, write, input);
      expect(again.outcome.replayed).toBe(true);
      expect(again.body.id).toBe(first.body.id);
    });

    it('never lets a closed-application applicant report on a tenant that is not theirs', async () => {
      const applicant = await registerFakePerson(api, keyStore, fakeEmail('closed-cross'));
      await seedApplication(applicant, franchise, 'rejected', 3);
      const index = await keyStore.blindIndex('safeguarding_reporter', applicant.personId);
      const verdict = await withTransactionContext(
        api.writer,
        { tenantIds: [otherFranchise], personId: applicant.personId, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`SELECT services.safeguarding_report_precheck_v2(${otherFranchise}::uuid,
                         ${index.hmac}::bytea, NULL, 'standard', NULL)`,
          ),
      ).then(
        () => 'allowed',
        (error: unknown) => sqlStateOf(error),
      );
      expect(verdict).toBe('42501');
    });
  });

  describe("a student's own report (Milestone 2 task 2)", () => {
    /** A signed-in student with a current delivering link to the tenant (as the record owner). */
    async function seedStudent(
      tenantId: string,
      reason: 'delivering' | 'teach_out' = 'delivering',
      ended = false,
    ): Promise<FakePerson> {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student'));
      const number = `S${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
      await owner.query('BEGIN');
      try {
        for (const table of ['sis.students', 'sis.student_tenant_links']) {
          await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
          await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        }
        await owner.query('INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)', [
          student.personId,
          number,
        ]);
        await owner.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now() - interval '2 days', $3, $4, gen_random_uuid())`,
          [
            student.personId,
            tenantId,
            reason,
            reason === 'teach_out' ? 'teach_out_plan' : 'program_enrollment',
          ],
        );
        if (ended) {
          await owner.query(
            `UPDATE sis.student_tenant_links SET valid_to = now() - interval '1 day'
              WHERE student_id = $1`,
            [student.personId],
          );
        }
        for (const table of ['sis.students', 'sis.student_tenant_links']) {
          await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
          await owner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        }
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
      return student;
    }

    /** Test-only: runs statements on one table as its owner, RLS and triggers lifted, in one transaction. */
    async function asTableOwner(table: string, work: () => Promise<unknown>): Promise<void> {
      await owner.query('BEGIN');
      try {
        await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        await work();
        await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        await owner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
    }

    /** Test-only: another current delivering link (mid-transfer). */
    async function addLink(student: FakePerson, tenantId: string): Promise<void> {
      await asTableOwner('sis.student_tenant_links', () =>
        owner.query(
          `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                 source_type, source_id)
           VALUES ($1, $2, now() - interval '1 hour', 'delivering', 'transfer',
                   gen_random_uuid())`,
          [student.personId, tenantId],
        ),
      );
    }

    /** Test-only: a new franchise that is no longer active (and optionally a centre under it). */
    async function suspendedFranchise(): Promise<string> {
      const tenantId = await createNetworkTenant(
        DB,
        'franchise',
        HQ_TENANT_ID,
        `Example Suspended ${randomUUID().slice(0, 8)}`,
      );
      await asTableOwner('core.tenants', () =>
        owner.query(`UPDATE core.tenants SET status = 'suspended' WHERE id = $1`, [tenantId]),
      );
      return tenantId;
    }

    const studentWrite = (person: FakePerson, description = 'Example student concern.') => ({
      write: {
        personId: person.personId,
        idempotency: idem('POST /v1/me/safeguarding-reports', { description }),
      },
      input: { priority: 'standard' as const, description },
    });

    it("reports to the student's franchise, reaches only the designated officer, and shows the student the status", async () => {
      const student = await seedStudent(franchise);
      const { write, input } = studentWrite(student);
      const reported = await reportConcernAsApplicant(api.writer, keyStore, alert, write, input);
      expect(reported.body).toMatchObject({ tenantId: franchise, status: 'open' });
      expect(
        await readOwnReportAsApplicant(api.writer, keyStore, student.personId, reported.body.id),
      ).toEqual(reported.body);
      expect(await read(officer, reported.body.id)).toMatchObject({
        tenantId: franchise,
        reporterPersonId: student.personId,
      });
      // Another officer and the franchise's own staff get nothing.
      expect((await problemOf(read(thirdOfficer, reported.body.id))).status).toBe(404);
      expect((await problemOf(read(reporter, reported.body.id))).status).toBe(404);
    });

    it('reports to the current franchise when the student is also an applicant elsewhere', async () => {
      const student = await seedStudent(franchise);
      await owner.query('BEGIN');
      try {
        await owner.query('ALTER TABLE admissions.applications DISABLE TRIGGER USER');
        await owner.query('ALTER TABLE admissions.applications NO FORCE ROW LEVEL SECURITY');
        await owner.query(
          `INSERT INTO admissions.applications
             (person_id, catalog_entry_id, intake_id, program_version_id, handling_tenant_id,
              application_number, policy_version_id, policy_accepted_at, answers_dek_id,
              form_answers_enc, status, submitted_at)
           VALUES ($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $2,
                   'A2027-0000002', gen_random_uuid(), now(), gen_random_uuid(),
                   '\\x49564501'::bytea || decode(repeat('00', 28), 'hex'), 'submitted', now())`,
          [student.personId, otherFranchise],
        );
        await owner.query('ALTER TABLE admissions.applications ENABLE TRIGGER USER');
        await owner.query('ALTER TABLE admissions.applications FORCE ROW LEVEL SECURITY');
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
      const { write, input } = studentWrite(student, 'Example concern of a student applicant.');
      const reported = await reportConcernAsApplicant(api.writer, keyStore, alert, write, input);
      expect(reported.body.tenantId).toBe(franchise);
    });

    it('follows a teach-out link; without a current link the report goes to HQ (never refused)', async () => {
      const taughtOut = await seedStudent(otherFranchise, 'teach_out');
      const first = studentWrite(taughtOut, 'Example concern during teach-out.');
      expect(
        (await reportConcernAsApplicant(api.writer, keyStore, alert, first.write, first.input)).body
          .tenantId,
      ).toBe(otherFranchise);
      const ended = await seedStudent(franchise, 'delivering', true);
      const second = studentWrite(ended, 'Example concern after the link ended.');
      expect(
        (await reportConcernAsApplicant(api.writer, keyStore, alert, second.write, second.input))
          .body.tenantId,
      ).toBe(HQ_TENANT_ID);
    });

    it('sends a report to HQ mid-transfer and when the franchise is no longer active', async () => {
      const moving = await seedStudent(franchise);
      await addLink(moving, otherFranchise);
      const first = studentWrite(moving, 'Example concern during a transfer.');
      expect(
        (await reportConcernAsApplicant(api.writer, keyStore, alert, first.write, first.input)).body
          .tenantId,
      ).toBe(HQ_TENANT_ID);
      const suspended = await suspendedFranchise();
      const stranded = await seedStudent(suspended);
      const second = studentWrite(stranded, 'Example concern at a suspended franchise.');
      expect(
        (await reportConcernAsApplicant(api.writer, keyStore, alert, second.write, second.input))
          .body.tenantId,
      ).toBe(HQ_TENANT_ID);
      // A centre under the suspended franchise counts as no longer active too.
      const centre = await createNetworkTenant(DB, 'centre', suspended, 'Example Centre Below');
      const atCentre = await seedStudent(centre);
      const third = studentWrite(atCentre, 'Example concern at a centre of a suspended franchise.');
      expect(
        (await reportConcernAsApplicant(api.writer, keyStore, alert, third.write, third.input)).body
          .tenantId,
      ).toBe(HQ_TENANT_ID);
    });

    it("refuses a student's flood like anyone's", async () => {
      const student = await seedStudent(franchise);
      for (let index = 0; index < 5; index += 1) {
        const { write, input } = studentWrite(student, `Example student concern ${index}.`);
        await reportConcernAsApplicant(api.writer, keyStore, alert, write, input);
      }
      const { write, input } = studentWrite(student, 'One report too many.');
      expect(
        await problemOf(reportConcernAsApplicant(api.writer, keyStore, alert, write, input)),
      ).toEqual({ status: 429, code: 'services.safeguarding_report_limit' });
    });

    it('never lets a student report on a tenant that is not theirs', async () => {
      const student = await seedStudent(franchise);
      const { input } = studentWrite(student);
      // A caller-chosen tenant through the staff path: refused in the database.
      expect(
        (
          await problemOf(
            reportConcern(
              api.writer,
              keyStore,
              alert,
              {
                caller: { personId: student.personId, tenantIds: [otherFranchise] },
                idempotency: idem(REPORT_ROUTE, input),
              },
              otherFranchise,
              input,
            ),
          )
        ).status,
      ).toBe(403);
    });
  });

  it('lets the assigned officer add notes and close the case; a closed case takes no note', async () => {
    const caseId = (await report(reporter)).body.id;
    const caller = await callerOf(officer);
    await addCaseNote(
      api.writer,
      keyStore,
      { caller, idempotency: idem('POST /v1/notes', { text: 'Example follow-up.' }) },
      caseId,
      'Example follow-up.',
    );
    const before = await read(officer, caseId);
    expect(before.notes.map((note) => [note.kind, note.authorPersonId])).toEqual([
      ['report', null],
      ['note', officer.personId],
    ]);

    const closed = await closeCase(
      api.writer,
      keyStore,
      { caller, idempotency: idem('POST /v1/closure') },
      caseId,
      { outcome: 'support_provided', rowVersion: before.rowVersion },
    );
    expect(closed.body).toMatchObject({ status: 'closed', outcome: 'support_provided' });
    expect(
      await problemOf(
        addCaseNote(
          api.writer,
          keyStore,
          { caller, idempotency: idem('POST /v1/notes', { text: 'Late note.' }) },
          caseId,
          'Late note.',
        ),
      ),
    ).toEqual({ status: 409, code: 'services.case_closed' });
    // A second officer cannot close or note someone else's case.
    expect(
      (
        await problemOf(
          closeCase(
            api.writer,
            keyStore,
            { caller: await callerOf(alternate), idempotency: idem('POST /v1/closure') },
            caseId,
            { outcome: 'no_further_action', rowVersion: closed.body.rowVersion },
          ),
        )
      ).status,
    ).toBe(404);
  });

  it('refuses a note past the per-case cap with a fixed 409', async () => {
    const caseId = (await report(reporter)).body.id;
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('SET ROLE fn_services_safeguarding');
      await client.query(
        `INSERT INTO sensitive.case_notes (tenant_id, ticket_id, kind, author_person_id, body_enc)
         SELECT $1, $2, 'note', $3, '\\x49564501'::bytea || pg_catalog.decode(repeat('00', 28), 'hex')
           FROM generate_series(1, 999)`,
        [franchise, caseId, officer.personId],
      );
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
    expect(
      await problemOf(
        addCaseNote(
          api.writer,
          keyStore,
          { caller: await callerOf(officer), idempotency: idem('POST /v1/notes') },
          caseId,
          'One note too many.',
        ),
      ),
    ).toEqual({ status: 409, code: 'services.case_note_limit' });
  });

  it('never deletes a case while it is open or under a legal hold, nor its records before it', async () => {
    const openCase = (await report(reporter)).body.id;
    const heldCase = (await report(reporter, { subjectPersonId: colleague.personId })).body.id;
    const caller = await callerOf(officer);
    const held = await read(officer, heldCase);
    await closeCase(
      api.writer,
      keyStore,
      { caller, idempotency: idem('POST /v1/closure') },
      heldCase,
      { outcome: 'no_further_action', rowVersion: held.rowVersion },
    );
    const holdBody = {
      scopeType: 'person' as const,
      scopeId: colleague.personId,
      reasonCode: 'litigation',
      caseReference: 'EX-2027/045',
    };
    await placeLegalHold(api.writer, {
      caller: await callerOf(privacyOfficer),
      idempotency: idem('POST /v1/legal-holds', holdBody),
      body: holdBody,
    });

    const attempt = async (statement: string, id: string): Promise<string> => {
      await owner.query('BEGIN');
      try {
        for (const table of ['services.tickets', 'sensitive.case_notes']) {
          await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        }
        await owner.query(statement, [id]);
        return 'deleted';
      } catch (error) {
        return /(services\.[a-z_]+):/.exec((error as Error).message)?.[1] ?? 'error';
      } finally {
        await owner.query('ROLLBACK');
      }
    };
    expect(await attempt('DELETE FROM services.tickets WHERE id = $1', openCase)).toBe(
      'services.case_not_deletable',
    );
    expect(await attempt('DELETE FROM services.tickets WHERE id = $1', heldCase)).toBe(
      'services.case_not_deletable',
    );
    expect(await attempt('DELETE FROM sensitive.case_notes WHERE ticket_id = $1', heldCase)).toBe(
      'services.case_not_deletable',
    );
    // Notes are append-only: no update for any role.
    expect(
      await attempt("UPDATE sensitive.case_notes SET kind = 'note' WHERE ticket_id = $1", heldCase),
    ).toBe('error');
  });

  it('keeps every case table behind the tenant wall for every login role', async () => {
    await report(otherReporter, { tenantId: otherFranchise });
    for (const [table, updateColumn] of [
      ['services.tickets', 'status'],
      ['services.ticket_events', 'event'],
      ['sensitive.case_notes', 'kind'],
      ['sensitive.case_access', 'end_reason'],
      ['services.idempotency_keys', 'route'],
    ] as const) {
      const violations = await checkCrossTenantIsolation({
        database: DB,
        table,
        tenantColumn: 'tenant_id',
        own: franchise,
        other: otherFranchise,
        updateColumn,
        readers: [],
      });
      expect({ table, violations }).toEqual({ table, violations: [] });
    }
  });
});
