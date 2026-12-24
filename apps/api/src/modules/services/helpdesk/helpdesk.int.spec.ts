import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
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
import { placeLegalHold } from '../../privacy/index.js';
import {
  addMyTicketMessage,
  addStaffMessage,
  assignTicket,
  closeTicket,
  handOverCase,
  listMyTickets,
  listOfficerCases,
  listStaffTickets,
  openApplicantTicket,
  openStaffTicket,
  readMyTicket,
  readOfficerCase,
  readStaffTicket,
  referTicket,
  reportConcern,
  routeWaitingSensitiveCases,
  withdrawMyTicket,
  type HelpdeskCaller,
  type OpenTicketInput,
  type StaffSeat,
} from '../index.js';
import { runRowKeySweep } from '../../../platform/index.js';
import { TICKET_KEY_SWEEP } from './helpdesk-jobs.js';

// The helpdesk against the real database (Milestone 1 task 55 "Tests"; SRS
// CMS-SVC-02, NFR-06, OPS-09, REG-06; migration 20261226200200). Every rule
// is the database's: the definers of fn_services_helpdesk check the code,
// the queue and the need to know again; the guards and CHECKs hold the steps
// for any writer. scratch_helpdesk is used only by this file.

const DB = 'scratch_helpdesk';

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

const SUPPORT: OpenTicketInput = {
  kind: 'support',
  topic: 'technical',
  priority: 'standard',
  description: 'Example question about an example course page.',
};

describe('the helpdesk (Milestone 1 task 55, CMS-SVC-02)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const alerts: OperationalAlert[] = [];
  const alert = (raised: OperationalAlert): void => {
    alerts.push(raised);
  };
  let api: DatabaseClients;
  let worker: DatabaseClients;
  let seeded: SeededOperator;
  let franchise: string;
  let centre: string;
  let otherFranchise: string;
  let requester: FakePerson;
  let centreStaff: FakePerson;
  let otherRequester: FakePerson;
  let agent: FakePerson;
  let secondAgent: FakePerson;
  let otherAgent: FakePerson;
  let hqAgent: FakePerson;
  let secondHqAgent: FakePerson;
  let specialist: FakePerson;
  let secondSpecialist: FakePerson;
  let safeguardingOfficer: FakePerson;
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

  async function callerOf(person: FakePerson): Promise<HelpdeskCaller> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return { personId: person.personId, tenantIds: access.tenantIds };
  }

  async function open(
    by: FakePerson,
    input: Partial<OpenTicketInput> = {},
    tenantId: string = franchise,
  ) {
    const body = { ...SUPPORT, ...input };
    return openStaffTicket(
      api.writer,
      keyStore,
      alert,
      {
        caller: await callerOf(by),
        idempotency: idem('POST /v1/tenants/{tenantId}/tickets', body),
      },
      tenantId,
      body,
    );
  }

  const agentSeat = (tenantId: string): StaffSeat => ({ role: 'agent', tenantId });
  const SPECIALIST: StaffSeat = { role: 'specialist' };

  async function read(by: FakePerson, seat: StaffSeat, ticketId: string) {
    return readStaffTicket(api.writer, keyStore, await callerOf(by), seat, ticketId);
  }

  async function queue(by: FakePerson, seat: StaffSeat): Promise<string[]> {
    const page = await listStaffTickets(api.writer, await callerOf(by), seat, { limit: 100 });
    return page.items.map((item) => item.id);
  }

  async function staffWrite(by: FakePerson, route: string, body: unknown = {}) {
    return { caller: await callerOf(by), idempotency: idem(route, body) };
  }

  async function auditTenantsOf(targetId: string): Promise<string[]> {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.query<{ tenant_id: string }>(
        'SELECT DISTINCT tenant_id::text FROM audit.events WHERE target_id = $1',
        [targetId],
      );
      return rows.map((row) => row.tenant_id);
    } finally {
      await sealer.end();
    }
  }

  async function auditReasonsOf(targetId: string): Promise<string[]> {
    const sealer = await connect('app_audit_sealer', DB);
    try {
      const { rows } = await sealer.query<{ reason_code: string | null }>(
        'SELECT reason_code FROM audit.events WHERE target_id = $1',
        [targetId],
      );
      return rows.map((row) => row.reason_code ?? '');
    } finally {
      await sealer.end();
    }
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    worker = createTestClients('app_worker', DB);
    seeded = await seedOperator(DB, api, keyStore);
    franchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise');
    centre = await createNetworkTenant(DB, 'centre', franchise, 'Example Centre');
    otherFranchise = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Other');
    requester = await member(franchise, 'counsellor', 'requester');
    centreStaff = await member(centre, 'centre_manager', 'centre-staff');
    otherRequester = await member(otherFranchise, 'counsellor', 'other-requester');
    agent = await member(franchise, 'support_agent', 'agent');
    secondAgent = await member(franchise, 'support_agent', 'second-agent');
    otherAgent = await member(otherFranchise, 'support_agent', 'other-agent');
    hqAgent = await member(HQ_TENANT_ID, 'hq_support_agent', 'hq-agent');
    secondHqAgent = await member(HQ_TENANT_ID, 'hq_support_agent', 'second-hq-agent');
    safeguardingOfficer = await member(HQ_TENANT_ID, 'safeguarding_officer', 'sg-officer');
    privacyOfficer = await member(HQ_TENANT_ID, 'privacy_officer', 'privacy-officer');
  });

  afterAll(async () => {
    await worker?.close();
    await api?.close();
  });

  it('keeps a sensitive case waiting without a specialist, alerts, and lets the worker route it', async () => {
    const opened = await open(requester, {
      kind: 'accessibility',
      topic: 'assessment_arrangements',
      description: 'Example request for extra time in example assessments.',
    });
    const ticketId = opened.body.id;
    expect(opened.body).toMatchObject({ sensitive: true, status: 'open', tenantId: franchise });
    expect(alerts).toContainEqual(
      expect.objectContaining({ code: 'sensitive-case-unassigned', subject: ticketId }),
    );
    expect(JSON.stringify(alerts)).not.toContain(requester.personId);
    expect(JSON.stringify(alerts)).not.toContain('extra time');

    specialist = await member(HQ_TENANT_ID, 'support_specialist', 'specialist');
    secondSpecialist = await member(HQ_TENANT_ID, 'support_specialist', 'second-specialist');
    const swept = await routeWaitingSensitiveCases(worker.writerPool, alert);
    expect(swept.routed).toBeGreaterThanOrEqual(1);
    expect(swept.waiting).toBe(0);
    const holders = [];
    for (const person of [specialist, secondSpecialist]) {
      if ((await queue(person, SPECIALIST)).includes(ticketId)) holders.push(person.personId);
    }
    expect(holders).toHaveLength(1);
  });

  it('routes a sensitive case to one specialist only; nobody else reads it (CMS-SVC-02)', async () => {
    const opened = await open(requester, {
      kind: 'counselling_referral',
      topic: 'wellbeing',
      description: 'Example request to talk to someone about example worries.',
    });
    const ticketId = opened.body.id;
    const holderOf = async (): Promise<FakePerson> => {
      for (const person of [specialist, secondSpecialist]) {
        if ((await queue(person, SPECIALIST)).includes(ticketId)) return person;
      }
      throw new Error('no specialist holds the case');
    };
    const holder = await holderOf();
    const other = holder === specialist ? secondSpecialist : specialist;

    const detail = await read(holder, SPECIALIST, ticketId);
    expect(detail.messages[0]?.text).toContain('example worries');
    expect(detail.requesterPersonId).toBe(requester.personId);
    expect(detail.history.map((entry) => entry.event)).toEqual(['opened', 'routed']);
    // The other specialist, the franchise's agents, HQ agents: not found.
    expect(await problemOf(read(other, SPECIALIST, ticketId))).toEqual({
      status: 404,
      code: undefined,
    });
    expect((await problemOf(read(agent, agentSeat(franchise), ticketId))).status).toBe(404);
    expect((await problemOf(read(hqAgent, agentSeat(HQ_TENANT_ID), ticketId))).status).toBe(404);
    expect(await queue(agent, agentSeat(franchise))).not.toContain(ticketId);
    expect(await queue(hqAgent, agentSeat(HQ_TENANT_ID))).not.toContain(ticketId);
    // A safeguarding officer never sees it either.
    expect(
      (
        await listOfficerCases(api.writer, await callerOf(safeguardingOfficer), { limit: 100 })
      ).items.map((item) => item.id),
    ).not.toContain(ticketId);
    expect(
      (
        await problemOf(
          readOfficerCase(api.writer, keyStore, await callerOf(safeguardingOfficer), ticketId),
        )
      ).status,
    ).toBe(404);
    // The requester reads their own ticket, never who answered.
    await addStaffMessage(
      api.writer,
      keyStore,
      await staffWrite(holder, 'POST /v1/sensitive-cases/{ticketId}/messages'),
      SPECIALIST,
      ticketId,
      'Example reply from the specialist.',
    );
    const own = await readMyTicket(api.writer, keyStore, requester.personId, ticketId);
    expect(own.messages.map((message) => message.from)).toEqual(['requester', 'staff']);
    expect(JSON.stringify(own)).not.toContain(holder.personId);
    expect(own.firstRespondedAt).not.toBeNull();
    expect(own.status).toBe('in_progress');

    // A hand-over: the case moves to the other specialist only (step-up at the route).
    expect(
      await problemOf(
        handOverCase(
          api.writer,
          await staffWrite(holder, 'POST /v1/sensitive-cases/{ticketId}/hand-over'),
          ticketId,
          requester.personId,
        ),
      ),
    ).toEqual({ status: 422, code: 'services.assignee_invalid' });
    await handOverCase(
      api.writer,
      await staffWrite(holder, 'POST /v1/sensitive-cases/{ticketId}/hand-over'),
      ticketId,
      other.personId,
    );
    expect((await problemOf(read(holder, SPECIALIST, ticketId))).status).toBe(404);
    const after = await read(other, SPECIALIST, ticketId);
    const closed = await closeTicket(
      api.writer,
      keyStore,
      await staffWrite(other, 'POST /v1/sensitive-cases/{ticketId}/closure'),
      SPECIALIST,
      ticketId,
      { outcome: 'referred_to_counselling', rowVersion: after.rowVersion },
    );
    expect(closed.body).toMatchObject({ status: 'closed', outcome: 'referred_to_counselling' });
    // Every event is on the HQ stream: the franchise's own stream shows nothing.
    expect(await auditTenantsOf(ticketId)).toEqual([HQ_TENANT_ID]);
    // No audit event names the kind or the outcome of a sensitive case (D15).
    const reasons = await auditReasonsOf(ticketId);
    expect(reasons).toContain('sensitive');
    expect(reasons).not.toContain('counselling_referral');
    expect(reasons).not.toContain('referred_to_counselling');
  });

  it("shows a franchise only its own non-sensitive tickets, its centres' included", async () => {
    const own = (await open(requester)).body.id;
    const fromCentre = (await open(centreStaff, {}, centre)).body.id;
    const elsewhere = (await open(otherRequester, {}, otherFranchise)).body.id;

    const mine = await queue(agent, agentSeat(franchise));
    expect(mine).toEqual(expect.arrayContaining([own, fromCentre]));
    expect(mine).not.toContain(elsewhere);
    expect((await problemOf(read(agent, agentSeat(franchise), elsewhere))).status).toBe(404);
    // Another franchise's path is outside the caller's scope.
    expect((await problemOf(read(agent, agentSeat(otherFranchise), elsewhere))).status).toBe(404);
    expect(await queue(otherAgent, agentSeat(otherFranchise))).toContain(elsewhere);
    // HQ's queue holds none of them until one is referred.
    expect(await queue(hqAgent, agentSeat(HQ_TENANT_ID))).not.toContain(own);
    // The HQ agent's role inherits down, so the franchise is in their scope,
    // but only a grant on the franchise itself works its queue: list, read
    // and write through the franchise seat are refused (need to know).
    expect((await callerOf(hqAgent)).tenantIds).toContain(franchise);
    expect(await problemOf(queue(hqAgent, agentSeat(franchise)))).toEqual({
      status: 403,
      code: 'services.permission_denied',
    });
    expect(await problemOf(read(hqAgent, agentSeat(franchise), own))).toEqual({
      status: 403,
      code: 'services.permission_denied',
    });
    expect(
      await problemOf(
        addStaffMessage(
          api.writer,
          keyStore,
          await staffWrite(
            hqAgent,
            'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/messages',
          ),
          agentSeat(franchise),
          own,
          'Example reply through the wrong seat.',
        ),
      ),
    ).toEqual({ status: 403, code: 'services.permission_denied' });
    expect(
      (
        await problemOf(
          assignTicket(
            api.writer,
            keyStore,
            await staffWrite(
              hqAgent,
              'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/assignment',
            ),
            franchise,
            own,
            { assigneePersonId: null, rowVersion: 1 },
          ),
        )
      ).status,
    ).toBe(403);

    // Reply, assign, refer to HQ: the franchise no longer works it.
    await addStaffMessage(
      api.writer,
      keyStore,
      await staffWrite(agent, 'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/messages'),
      agentSeat(franchise),
      own,
      'Example first reply.',
    );
    let detail = await read(agent, agentSeat(franchise), own);
    expect(detail.firstRespondedAt).not.toBeNull();
    expect(
      await problemOf(
        assignTicket(
          api.writer,
          keyStore,
          await staffWrite(
            agent,
            'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/assignment',
          ),
          franchise,
          own,
          { assigneePersonId: otherAgent.personId, rowVersion: detail.rowVersion },
        ),
      ),
    ).toEqual({ status: 422, code: 'services.assignee_invalid' });
    // Nor is an HQ agent (whose role only inherits down) a franchise assignee.
    expect(
      await problemOf(
        assignTicket(
          api.writer,
          keyStore,
          await staffWrite(
            agent,
            'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/assignment',
          ),
          franchise,
          own,
          { assigneePersonId: hqAgent.personId, rowVersion: detail.rowVersion },
        ),
      ),
    ).toEqual({ status: 422, code: 'services.assignee_invalid' });
    detail = (
      await assignTicket(
        api.writer,
        keyStore,
        await staffWrite(
          agent,
          'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/assignment',
        ),
        franchise,
        own,
        { assigneePersonId: secondAgent.personId, rowVersion: detail.rowVersion },
      )
    ).body;
    expect(detail.assignedToPersonId).toBe(secondAgent.personId);
    await referTicket(
      api.writer,
      alert,
      await staffWrite(agent, 'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/referral'),
      franchise,
      own,
      { to: 'hq', rowVersion: detail.rowVersion },
    );
    expect((await problemOf(read(agent, agentSeat(franchise), own))).status).toBe(404);
    const atHq = await read(hqAgent, agentSeat(HQ_TENANT_ID), own);
    expect(atHq).toMatchObject({ handlingTenantId: HQ_TENANT_ID, assignedToPersonId: null });
    // HQ refers it back to the franchise.
    await referTicket(
      api.writer,
      alert,
      await staffWrite(hqAgent, 'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/referral'),
      HQ_TENANT_ID,
      own,
      { to: 'franchise', rowVersion: atHq.rowVersion },
    );
    expect((await read(agent, agentSeat(franchise), own)).handlingTenantId).toBe(franchise);
  });

  it('sends a critical ticket to HQ at once (OPS-09)', async () => {
    const critical = (await open(requester, { priority: 'critical' })).body;
    expect(await queue(hqAgent, agentSeat(HQ_TENANT_ID))).toContain(critical.id);
    expect(await queue(agent, agentSeat(franchise))).not.toContain(critical.id);
    const due = Date.parse(critical.firstResponseDueAt) - Date.parse(critical.createdAt);
    expect(due).toBe(60 * 60 * 1000);
  });

  it('raises a complaint about the franchise at HQ; the franchise never sees it (REG-06)', async () => {
    const complaint = (
      await open(requester, {
        kind: 'complaint',
        topic: 'staff_conduct',
        description: 'Example complaint about example local handling.',
        aboutMyFranchise: true,
      })
    ).body;
    expect(complaint.tenantId).toBe(HQ_TENANT_ID);
    expect(await queue(agent, agentSeat(franchise))).not.toContain(complaint.id);
    expect((await problemOf(read(agent, agentSeat(franchise), complaint.id))).status).toBe(404);
    const atHq = await read(hqAgent, agentSeat(HQ_TENANT_ID), complaint.id);
    expect(atHq).toMatchObject({ aboutTenantId: franchise, requesterPersonId: requester.personId });
    // It is never sent back to the franchise.
    expect(
      await problemOf(
        referTicket(
          api.writer,
          alert,
          await staffWrite(
            hqAgent,
            'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/referral',
          ),
          HQ_TENANT_ID,
          complaint.id,
          { to: 'franchise', rowVersion: atHq.rowVersion },
        ),
      ),
    ).toEqual({ status: 422, code: 'services.referral_invalid' });
    expect(await auditTenantsOf(complaint.id)).toEqual([HQ_TENANT_ID]);

    // HQ decides; the requester appeals; whoever decided never handles the appeal.
    await closeTicket(
      api.writer,
      keyStore,
      await staffWrite(hqAgent, 'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/closure'),
      agentSeat(HQ_TENANT_ID),
      complaint.id,
      { outcome: 'not_upheld', rowVersion: atHq.rowVersion },
    );
    const appeal = (
      await open(requester, {
        kind: 'appeal',
        topic: 'complaint_outcome',
        description: 'Example appeal of the example decision.',
        appealOfTicketId: complaint.id,
      })
    ).body;
    expect(appeal).toMatchObject({ tenantId: HQ_TENANT_ID, appealOfTicketId: complaint.id });
    expect(await queue(hqAgent, agentSeat(HQ_TENANT_ID))).not.toContain(appeal.id);
    expect((await problemOf(read(hqAgent, agentSeat(HQ_TENANT_ID), appeal.id))).status).toBe(404);
    expect((await read(secondHqAgent, agentSeat(HQ_TENANT_ID), appeal.id)).aboutTenantId).toBe(
      franchise,
    );
    // One appeal per complaint.
    expect(
      await problemOf(
        open(requester, {
          kind: 'appeal',
          topic: 'complaint_outcome',
          appealOfTicketId: complaint.id,
        }),
      ),
    ).toEqual({ status: 422, code: 'services.appeal_invalid' });
  });

  it('refuses a flood of new tickets or messages from one person', async () => {
    const flooder = await member(franchise, 'counsellor', 'flooder');
    let last: string | undefined;
    for (let index = 0; index < 10; index += 1) last = (await open(flooder)).body.id;
    // A refused request never costs a data key (the pre-check runs first).
    const keys = vi.spyOn(keyStore, 'createDataKey');
    try {
      expect(await problemOf(open(flooder))).toEqual({
        status: 429,
        code: 'services.ticket_limit',
      });
      expect(
        (
          await problemOf(
            open(flooder, { kind: 'appeal', topic: 'complaint_outcome', appealOfTicketId: last! }),
          )
        ).status,
      ).toBe(429);
      expect(keys).not.toHaveBeenCalled();
    } finally {
      keys.mockRestore();
    }
    // Across tenants too: HQ is one of them (a complaint about the franchise).
    expect(
      await problemOf(
        open(flooder, { kind: 'complaint', topic: 'service', aboutMyFranchise: true }),
      ),
    ).toEqual({ status: 429, code: 'services.ticket_limit' });
    const write = () => ({
      personId: flooder.personId,
      idempotency: idem('POST /v1/me/tickets/{ticketId}/messages'),
    });
    for (let index = 0; index < 30; index += 1) {
      await addMyTicketMessage(api.writer, keyStore, write(), last!, `Example message ${index}.`);
    }
    expect(
      await problemOf(addMyTicketMessage(api.writer, keyStore, write(), last!, 'One too many.')),
    ).toEqual({ status: 429, code: 'services.message_rate_limit' });
  });

  it('lets an applicant open a ticket at HQ, list it and withdraw it; a retry makes no second ticket', async () => {
    const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant'));
    const input: OpenTicketInput = {
      kind: 'accessibility',
      topic: 'application_process',
      priority: 'standard',
      description: 'Example request for an accessible way to apply.',
    };
    const write = { personId: applicant.personId, idempotency: idem('POST /v1/me/tickets', input) };
    const opened = await openApplicantTicket(api.writer, keyStore, alert, write, input);
    expect(opened.body).toMatchObject({ tenantId: HQ_TENANT_ID, sensitive: true });
    const retried = await openApplicantTicket(api.writer, keyStore, alert, write, input);
    expect(retried.outcome.replayed).toBe(true);
    expect(retried.body.id).toBe(opened.body.id);
    const page = await listMyTickets(api.writer, applicant.personId, { limit: 100 });
    expect(page.items.map((item) => item.id)).toEqual([opened.body.id]);
    // Another person never reads it.
    expect(
      (await problemOf(readMyTicket(api.writer, keyStore, requester.personId, opened.body.id)))
        .status,
    ).toBe(404);
    const withdrawn = await withdrawMyTicket(
      api.writer,
      keyStore,
      {
        personId: applicant.personId,
        idempotency: idem('POST /v1/me/tickets/{ticketId}/withdrawal'),
      },
      opened.body.id,
      opened.body.rowVersion,
    );
    expect(withdrawn.body).toMatchObject({ status: 'closed', outcome: 'withdrawn' });
    expect(
      await problemOf(
        addMyTicketMessage(
          api.writer,
          keyStore,
          {
            personId: applicant.personId,
            idempotency: idem('POST /v1/me/tickets/{ticketId}/messages'),
          },
          opened.body.id,
          'Example late message.',
        ),
      ),
    ).toEqual({ status: 409, code: 'services.ticket_closed' });
  });

  describe("a student's own ticket (Milestone 2 task 2)", () => {
    /** A signed-in student with a current delivering link to the tenant (as the record owner). */
    async function seedStudent(
      tenantId: string,
      reason: 'delivering' | 'teach_out' = 'delivering',
      ended = false,
    ): Promise<FakePerson> {
      const student = await registerFakePerson(api, keyStore, fakeEmail('student'));
      const number = `S${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        for (const table of ['sis.students', 'sis.student_tenant_links']) {
          await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
          await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        }
        await client.query(
          'INSERT INTO sis.students (student_id, student_number) VALUES ($1, $2)',
          [student.personId, number],
        );
        await client.query(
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
          await client.query(
            `UPDATE sis.student_tenant_links SET valid_to = now() - interval '1 day'
              WHERE student_id = $1`,
            [student.personId],
          );
        }
        for (const table of ['sis.students', 'sis.student_tenant_links']) {
          await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
          await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        await client.end();
      }
      return student;
    }

    /** Test-only, as the table owners: another current link, or a suspended franchise. */
    async function asOwner(statements: readonly [string, readonly unknown[]][], table: string) {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        for (const [text, values] of statements) await client.query(text, [...values]);
        await client.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        await client.end();
      }
    }

    const studentOpen = (student: FakePerson, input: OpenTicketInput) =>
      openApplicantTicket(
        api.writer,
        keyStore,
        alert,
        { personId: student.personId, idempotency: idem('POST /v1/me/tickets', input) },
        input,
      );

    it("sends a student's ticket to their franchise, where its agents see it", async () => {
      const student = await seedStudent(franchise);
      const opened = await studentOpen(student, {
        kind: 'support',
        topic: 'other',
        priority: 'standard',
        description: 'Example student question about a course.',
      });
      expect(opened.body.tenantId).toBe(franchise);
      expect(await queue(agent, agentSeat(franchise))).toContain(opened.body.id);
      const page = await listMyTickets(api.writer, student.personId, { limit: 100 });
      expect(page.items.map((item) => item.id)).toEqual([opened.body.id]);
    });

    it("raises a student's complaint about their franchise at HQ and hides the student from it", async () => {
      const student = await seedStudent(franchise);
      const complaint = (
        await studentOpen(student, {
          kind: 'complaint',
          topic: 'staff_conduct',
          priority: 'standard',
          description: 'Example student complaint about example local handling.',
          aboutMyFranchise: true,
        })
      ).body;
      expect(complaint.tenantId).toBe(HQ_TENANT_ID);
      expect(await queue(agent, agentSeat(franchise))).not.toContain(complaint.id);
      expect((await problemOf(read(agent, agentSeat(franchise), complaint.id))).status).toBe(404);
      expect(await read(hqAgent, agentSeat(HQ_TENANT_ID), complaint.id)).toMatchObject({
        aboutTenantId: franchise,
        requesterPersonId: student.personId,
      });
    });

    it("keeps a student's ticket from other franchises and refuses another tenant (cross-tenant)", async () => {
      const student = await seedStudent(franchise);
      const opened = await studentOpen(student, {
        kind: 'support',
        topic: 'other',
        priority: 'standard',
        description: 'Example student question kept to one franchise.',
      });
      expect(await queue(otherAgent, agentSeat(otherFranchise))).not.toContain(opened.body.id);
      expect(
        (await problemOf(read(otherAgent, agentSeat(otherFranchise), opened.body.id))).status,
      ).toBe(404);
      // A caller-chosen tenant through the staff path: refused in the database.
      expect(
        (
          await problemOf(
            openStaffTicket(
              api.writer,
              keyStore,
              alert,
              {
                caller: { personId: student.personId, tenantIds: [otherFranchise] },
                idempotency: idem('POST /v1/tenants/{tenantId}/tickets', SUPPORT),
              },
              otherFranchise,
              SUPPORT,
            ),
          )
        ).status,
      ).toBe(403);
    });

    it('follows a teach-out link, and falls back to HQ without a current link', async () => {
      const taughtOut = await seedStudent(otherFranchise, 'teach_out');
      const input: OpenTicketInput = {
        kind: 'support',
        topic: 'other',
        priority: 'standard',
        description: 'Example question during teach-out.',
      };
      expect((await studentOpen(taughtOut, input)).body.tenantId).toBe(otherFranchise);
      const ended = await seedStudent(franchise, 'delivering', true);
      expect((await studentOpen(ended, input)).body.tenantId).toBe(HQ_TENANT_ID);
    });

    it('sends a ticket to HQ mid-transfer and when the franchise is no longer active', async () => {
      const input: OpenTicketInput = {
        kind: 'support',
        topic: 'other',
        priority: 'standard',
        description: 'Example question while moving.',
      };
      const moving = await seedStudent(franchise);
      await asOwner(
        [
          [
            `INSERT INTO sis.student_tenant_links (student_id, tenant_id, valid_from, reason,
                                                   source_type, source_id)
             VALUES ($1, $2, now() - interval '1 hour', 'delivering', 'transfer',
                     gen_random_uuid())`,
            [moving.personId, otherFranchise],
          ],
        ],
        'sis.student_tenant_links',
      );
      expect((await studentOpen(moving, input)).body.tenantId).toBe(HQ_TENANT_ID);
      const suspended = await createNetworkTenant(
        DB,
        'franchise',
        HQ_TENANT_ID,
        `Example Suspended ${randomUUID().slice(0, 8)}`,
      );
      await asOwner(
        [[`UPDATE core.tenants SET status = 'suspended' WHERE id = $1`, [suspended]]],
        'core.tenants',
      );
      const stranded = await seedStudent(suspended);
      expect((await studentOpen(stranded, input)).body.tenantId).toBe(HQ_TENANT_ID);
      // A centre under the suspended franchise counts as no longer active too.
      const centre = await createNetworkTenant(DB, 'centre', suspended, 'Example Centre Below');
      const atCentre = await seedStudent(centre);
      expect((await studentOpen(atCentre, input)).body.tenantId).toBe(HQ_TENANT_ID);
    });

    it("refuses a student's flood of new tickets", async () => {
      const student = await seedStudent(franchise);
      for (let index = 0; index < 10; index += 1) {
        await studentOpen(student, {
          kind: 'support',
          topic: 'other',
          priority: 'standard',
          description: `Example student question ${index}.`,
        });
      }
      expect(
        await problemOf(
          studentOpen(student, {
            kind: 'support',
            topic: 'other',
            priority: 'standard',
            description: 'One question too many.',
          }),
        ),
      ).toMatchObject({ status: 429 });
    });
  });

  it('keeps safeguarding cases out of every helpdesk path', async () => {
    const reported = await reportConcern(
      api.writer,
      keyStore,
      alert,
      {
        caller: await callerOf(requester),
        idempotency: idem('POST /v1/tenants/{tenantId}/safeguarding-reports'),
      },
      franchise,
      { priority: 'standard', description: 'Example safeguarding concern.' },
    );
    const caseId = reported.body.id;
    expect(await queue(agent, agentSeat(franchise))).not.toContain(caseId);
    expect(await queue(hqAgent, agentSeat(HQ_TENANT_ID))).not.toContain(caseId);
    expect(await queue(specialist, SPECIALIST)).not.toContain(caseId);
    for (const [person, seat] of [
      [agent, agentSeat(franchise)],
      [hqAgent, agentSeat(HQ_TENANT_ID)],
      [specialist, SPECIALIST],
    ] as const) {
      expect((await problemOf(read(person, seat, caseId))).status).toBe(404);
    }
    expect(
      (await problemOf(readMyTicket(api.writer, keyStore, requester.personId, caseId))).status,
    ).toBe(404);
    // The worker's routing never touches it.
    await routeWaitingSensitiveCases(worker.writerPool, alert);
    const owner = await connect(MIGRATOR_ROLE, DB);
    try {
      await owner.query('BEGIN');
      await owner.query('SET ROLE fn_services_helpdesk');
      const { rows } = await owner.query('SELECT 1 FROM services.tickets WHERE id = $1', [caseId]);
      expect(rows).toEqual([]);
      const access = await owner.query('SELECT 1 FROM sensitive.case_access WHERE ticket_id = $1', [
        caseId,
      ]);
      expect(access.rows).toEqual([]);
      await owner.query('ROLLBACK');
    } finally {
      await owner.end();
    }
  });

  it('holds the ticket steps and the access rules for any writer', async () => {
    const ticketId = (await open(requester)).body.id;
    const owner = await connect(MIGRATOR_ROLE, DB);
    const attempt = async (statement: string, params: unknown[]): Promise<string> => {
      await owner.query('BEGIN');
      try {
        // The owner role past its definers' own checks, still under its
        // policies, CHECKs and guards (test-only, like asOwnerRole()); no
        // person is signed in.
        await owner.query('SET ROLE fn_services_helpdesk');
        await owner.query(statement, params);
        return 'ok';
      } catch (error) {
        return /(services\.[a-z_]+):/.exec((error as Error).message)?.[1] ?? sqlStateOf(error);
      } finally {
        await owner.query('ROLLBACK');
      }
    };
    try {
      // What was raised has no update grant at all.
      expect(
        await attempt(
          "UPDATE services.tickets SET topic = 'other', row_version = row_version + 1 WHERE id = $1",
          [ticketId],
        ),
      ).toBe('42501');
      expect(
        await attempt(
          "UPDATE services.tickets SET kind = 'safeguarding', row_version = row_version + 1 WHERE id = $1",
          [ticketId],
        ),
      ).not.toBe('ok');
      // Only a signed-in person changes a ticket.
      expect(
        await attempt(
          `UPDATE services.tickets SET status = 'closed', outcome = 'resolved', closed_by = $2,
                  row_version = row_version + 1 WHERE id = $1`,
          [ticketId, requester.personId],
        ),
      ).toBe('services.permission_denied');
      // A hand-over never names its granter as the grantee (the task 45 CHECK).
      expect(
        await attempt(
          `INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind,
                                              granted_by, reason_code)
           VALUES ($1, $2, $3, 'assigned', $3, 'handed_over')`,
          [franchise, ticketId, agent.personId],
        ),
      ).not.toBe('ok');
      // The helpdesk's policies never admit a safeguarding access reason.
      expect(
        await attempt(
          `INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind,
                                              reason_code)
           VALUES ($1, $2, $3, 'automatic', 'designated_officer')`,
          [franchise, ticketId, agent.personId],
        ),
      ).toBe('42501');
      // Messages are append-only.
      expect(
        await attempt(
          "UPDATE sensitive.ticket_messages SET author_role = 'staff' WHERE ticket_id = $1",
          [ticketId],
        ),
      ).not.toBe('ok');
    } finally {
      await owner.end();
    }
    // No login role reads the helpdesk tables directly, the franchise included.
    for (const table of [
      'services.tickets',
      'services.helpdesk_events',
      'services.helpdesk_activity',
      'sensitive.ticket_messages',
      'sensitive.case_access',
    ]) {
      const failure = await withTransactionContext(
        api.writer,
        { tenantIds: [franchise], personId: agent.personId, scopeAll: false },
        (tx) => tx.execute(sql.raw(`SELECT 1 FROM ${table}`)),
      ).then(
        () => 'read',
        (error: unknown) => sqlStateOf(error),
      );
      expect({ table, failure }).toEqual({ table, failure: '42501' });
    }
  });

  it('sends a complaint about staff conduct to HQ even when the box is not ticked', async () => {
    const complaint = (
      await open(requester, {
        kind: 'complaint',
        topic: 'staff_conduct',
        description: 'Example complaint about example conduct.',
      })
    ).body;
    expect(complaint.tenantId).toBe(HQ_TENANT_ID);
    expect(await queue(agent, agentSeat(franchise))).not.toContain(complaint.id);
    expect((await read(secondHqAgent, agentSeat(HQ_TENANT_ID), complaint.id)).aboutTenantId).toBe(
      franchise,
    );
  });

  it('gives a sensitive case only to its newest grant: a stale grant never comes back', async () => {
    const ticketId = (
      await open(requester, {
        kind: 'counselling_referral',
        topic: 'personal',
        description: 'Example request for a referral.',
      })
    ).body.id;
    const holder = (await queue(specialist, SPECIALIST)).includes(ticketId)
      ? specialist
      : secondSpecialist;
    const next = holder === specialist ? secondSpecialist : specialist;
    // What the worker does when the holder lost the role: a newer automatic
    // grant (written here as the owner role, past the definers' checks).
    const owner = await connect(MIGRATOR_ROLE, DB);
    try {
      await owner.query('BEGIN');
      await owner.query('SET ROLE fn_services_helpdesk');
      await owner.query(
        `INSERT INTO sensitive.case_access (tenant_id, ticket_id, person_id, grant_kind,
                                            reason_code)
         VALUES ($1, $2, $3, 'automatic', 'specialist_routing')`,
        [franchise, ticketId, next.personId],
      );
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    expect((await problemOf(read(holder, SPECIALIST, ticketId))).status).toBe(404);
    expect(await queue(holder, SPECIALIST)).not.toContain(ticketId);
    expect((await read(next, SPECIALIST, ticketId)).id).toBe(ticketId);
  });

  it('keeps a complaint about a franchise while the franchise is under a legal hold', async () => {
    const complaint = (
      await open(requester, {
        kind: 'complaint',
        topic: 'service',
        description: 'Example complaint kept under a hold.',
        aboutMyFranchise: true,
      })
    ).body;
    const atHq = await read(secondHqAgent, agentSeat(HQ_TENANT_ID), complaint.id);
    await closeTicket(
      api.writer,
      keyStore,
      await staffWrite(
        secondHqAgent,
        'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/closure',
      ),
      agentSeat(HQ_TENANT_ID),
      complaint.id,
      { outcome: 'upheld', rowVersion: atHq.rowVersion },
    );
    const owner = await connect(MIGRATOR_ROLE, DB);
    const attempt = async (): Promise<string> => {
      await owner.query('BEGIN');
      try {
        await owner.query('ALTER TABLE services.tickets NO FORCE ROW LEVEL SECURITY');
        await owner.query('DELETE FROM services.tickets WHERE id = $1', [complaint.id]);
        return 'deleted';
      } catch (error) {
        return /(services\.[a-z_]+):/.exec((error as Error).message)?.[1] ?? sqlStateOf(error);
      } finally {
        await owner.query('ROLLBACK');
      }
    };
    try {
      // Without a hold only its history keeps it (a foreign key).
      expect(await attempt()).toBe('23503');
      const holdBody = {
        scopeType: 'tenant' as const,
        scopeId: franchise,
        reasonCode: 'litigation',
        caseReference: 'EX-2027/055',
      };
      await placeLegalHold(api.writer, {
        caller: await callerOf(privacyOfficer),
        idempotency: idem('POST /v1/legal-holds', holdBody),
        body: holdBody,
      });
      expect(await attempt()).toBe('services.ticket_not_deletable');
    } finally {
      await owner.end();
    }
  });

  it('destroys a closed ticket key past its retention rule, never under a franchise hold (M1-67c)', async () => {
    // The complaint about the franchise of the test above stays under its
    // hold; an applicant's withdrawn ticket at HQ is past the rule.
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query(
        `INSERT INTO privacy.retention_rules (id, data_category, country_code, version_no,
           legal_basis, keep_for_months, trigger_event, action, legal_review, valid_from, status)
         VALUES ($1, 'helpdesk_ticket', NULL, 1, 'legitimate_interest', 72, 'closed', 'shred',
                 'pending', current_date - 1, 'published')
         ON CONFLICT DO NOTHING`,
        [randomUUID()],
      );
    } finally {
      await sync.end();
    }
    // A fresh requester of the same franchise (the flood limit counts earlier tests).
    const complainant = await member(franchise, 'counsellor', 'requester-retention');
    const complaint = (
      await open(complainant, {
        kind: 'complaint',
        topic: 'service',
        description: 'Example complaint about the franchise, kept.',
        aboutMyFranchise: true,
      })
    ).body;
    const atHq = await read(secondHqAgent, agentSeat(HQ_TENANT_ID), complaint.id);
    await closeTicket(
      api.writer,
      keyStore,
      await staffWrite(
        secondHqAgent,
        'POST /v1/tenants/{tenantId}/support-tickets/{ticketId}/closure',
      ),
      agentSeat(HQ_TENANT_ID),
      complaint.id,
      { outcome: 'upheld', rowVersion: atHq.rowVersion },
    );
    const applicant = await registerFakePerson(api, keyStore, fakeEmail('applicant-retention'));
    const input: OpenTicketInput = {
      kind: 'support',
      topic: 'application',
      priority: 'standard',
      description: 'Example question, answered long ago.',
    };
    const opened = await openApplicantTicket(
      api.writer,
      keyStore,
      alert,
      { personId: applicant.personId, idempotency: idem('POST /v1/me/tickets', input) },
      input,
    );
    await withdrawMyTicket(
      api.writer,
      keyStore,
      {
        personId: applicant.personId,
        idempotency: idem('POST /v1/me/tickets/{ticketId}/withdrawal'),
      },
      opened.body.id,
      opened.body.rowVersion,
    );
    const owner = await connect(MIGRATOR_ROLE, DB);
    try {
      // A hold on the franchise the complaint is about (the complaint sits
      // on HQ, so only that tenant keeps it), loaded as the owner.
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE privacy.legal_holds NO FORCE ROW LEVEL SECURITY');
      await owner.query('ALTER TABLE privacy.legal_holds DISABLE TRIGGER USER');
      await owner.query(
        `INSERT INTO privacy.legal_holds (tenant_id, scope_type, scope_id, reason_code,
           case_reference, placed_by)
         VALUES ($1, 'tenant', $2, 'litigation', 'EX-2027/067', $3)`,
        [HQ_TENANT_ID, franchise, privacyOfficer.personId],
      );
      await owner.query('ALTER TABLE privacy.legal_holds ENABLE TRIGGER USER');
      await owner.query('ALTER TABLE privacy.legal_holds FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
      // Closed seven years ago (as the owner, test-only).
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE services.tickets NO FORCE ROW LEVEL SECURITY');
      await owner.query('ALTER TABLE services.tickets DISABLE TRIGGER USER');
      await owner.query(
        `UPDATE services.tickets SET closed_at = now() - interval '7 years'
          WHERE id = ANY ($1::uuid[])`,
        [[complaint.id, opened.body.id]],
      );
      await owner.query('ALTER TABLE services.tickets ENABLE TRIGGER USER');
      await owner.query('ALTER TABLE services.tickets FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
      const result = await runRowKeySweep(worker.writerPool, keyStore, TICKET_KEY_SWEEP, alert);
      expect(result.failed).toBe(0);
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE services.ticket_key_destructions NO FORCE ROW LEVEL SECURITY');
      const { rows } = await owner.query<{ ticket_id: string }>(
        `SELECT ticket_id::text FROM services.ticket_key_destructions
          WHERE ticket_id = ANY ($1::uuid[])`,
        [[complaint.id, opened.body.id]],
      );
      await owner.query('ROLLBACK');
      // The franchise it is about is under a hold: its key stays.
      expect(rows.map((row) => row.ticket_id)).toEqual([opened.body.id]);
    } finally {
      await owner.end();
    }
    // The applicant's messages read as gone; the ticket itself stays.
    const mine = await readMyTicket(api.writer, keyStore, applicant.personId, opened.body.id);
    expect(mine.messages.every((message) => message.text === null)).toBe(true);
    expect(mine.status).toBe('closed');
  });

  it('keeps every helpdesk table behind the tenant wall for every login role', async () => {
    for (const [table, updateColumn] of [
      ['services.helpdesk_events', 'event'],
      ['services.helpdesk_activity', 'activity'],
      ['sensitive.ticket_messages', 'author_role'],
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
