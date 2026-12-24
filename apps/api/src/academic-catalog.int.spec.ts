import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  HQ_TENANT_ID,
  MIGRATOR_ROLE,
  idempotencyRequestHash,
  loadCallerAccess,
  withTransactionContext,
  type DatabaseClients,
  type IdempotencyRequest,
  type TransactionContext,
} from './platform/index.js';
import { signedAgreementFor } from './platform/db/testing/agreement-fixtures.js';
import { checkCrossTenantIsolation } from './platform/db/testing/cross-tenant-kit.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedOperator,
  staffContext,
  type FakePerson,
} from './platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from './platform/db/testing/test-database.js';
import { LocalKeyStore } from './platform/key-store/testing/local-key-store.js';
import {
  createCatalogEntry,
  listCatalogEntries,
  listMarketableIntakes,
  listPublicCatalog,
  PublicCatalogGuard,
  publishCatalogEntry,
  readCatalogEntry,
  readPublicCatalogEntry,
  readPublicCatalogFilters,
  reconcileCatalogListings,
  withdrawCatalogEntry,
  type CatalogWriteRequest,
  type PublicCatalogListQuery,
} from './modules/admissions/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
  type FinanceWriteRequest,
} from './modules/finance/index.js';
import {
  createCalendar,
  createIntake,
  createOffering,
  createSection,
  createSession,
  readSession,
  setSessionDate,
  updateIntake,
  updateOfferingCapacity,
  type StructureWriteRequest,
} from './modules/sis/index.js';
import { transitionRule } from './modules/tenancy/index.js';
import { lifecycleReadyFor } from './platform/db/testing/onboarding-fixtures.js';

// Academic structure, intakes and the program catalog (Milestone 1 task 22
// "Done when"; CMS-ADM-01, CMS-SIS-03, HEF-03, REG-01, REG-02; milestone
// Decisions 16; migrations 20261222130000 to 20261222130400), against the
// migrated database through the modules' application functions:
//
// - only HQ staff write the academic structure; key dates keep their order;
//   an intake closes before its session ends; changes name the row version;
// - the public catalog shows the catalog version and effective date
//   (CMS-ADM-01) and the awarding body and recognition notes exactly as
//   authorized (HEF-03);
// - a program not authorized for the franchise's country never appears;
//   an unpublished, withdrawn or expired entry is hidden; a program without
//   a current approved authorization is marked not open;
// - catalog entries keep the tenant wall and their status timeline.
//
// Every country is an ISO user-assigned code (XP to XS), every person and
// signatory fake. Sessions, deadlines and windows sit far from today (2020,
// 2099), so the answers do not depend on the date the tests run.

const DB = 'scratch_academic_catalog';
/** The fixture program EX-CERT and its version 2, with entry criteria and outcomes. */
const PROGRAM = '019b2a01-0000-7000-8000-000000000401';
const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
/** The fixture course EX101 v1. */
const COURSE_VERSION = '019b2a01-0000-7000-8000-000000000302';
const AWARDING_BODY = 'Imperial Virtual University';
const RECOGNITION = 'Example recognition note: fake test text, not a legal statement.';
const AREAS = [
  'franchise_disclosure',
  'registration',
  'education_licensing',
  'consumer_protection',
  'tax',
  'privacy',
  'employment',
  'ai_delivery',
];
const ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];

function signoffs(): string {
  return JSON.stringify(
    ROLES.map((role, index) => ({
      role,
      signatory: `fixture_signatory_${'abcde'[index]}`,
      signed_on: '2026-12-20',
    })),
  );
}

function review(): string {
  return JSON.stringify(
    AREAS.map((area) => ({
      area,
      outcome: 'cleared',
      evidence_ref: `fixture/evidence/${area}`,
      reviewed_on: '2026-12-20',
    })),
  );
}

/** Runs `work` in one transaction as app_refdata_sync, the only writer of kind R rows. */
async function asRefdataSync<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect('app_refdata_sync', DB);
  try {
    await client.query('BEGIN');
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
 * Test-only: rows written as the table owner, past the guard triggers (a
 * repair). FORCE binds the owner too, so the table is unforced for this one
 * transaction only.
 */
async function asTableOwner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(MIGRATOR_ROLE, DB);
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE admissions.catalog_entries NO FORCE ROW LEVEL SECURITY');
    const result = await work(client);
    await client.query('ALTER TABLE admissions.catalog_entries FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** No reuse between steps: each test sees the catalog as it is now. */
const uncached = new PublicCatalogGuard({ cacheMs: 0, maxInFlight: 100 });

function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
  };
}

describe('academic structure, intakes and catalog (M1-22)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  let sealer: DatabaseClients;
  let runbookA: FakePerson;
  let runbookB: FakePerson;
  let privacyOfficer: FakePerson;
  let directorB: FakePerson;
  let directorC: FakePerson;
  let tenantCounter = 0;
  /** An HQ registrar: a person whose scope holds the HQ tenant. */
  const registrar = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
  /** Active franchises: XP (authorized), XQ (no authorization), XR (not yet valid). */
  let franchiseXp: string;
  let franchiseXq: string;
  let franchiseXr: string;
  let sessionId: string;
  let intakeId: string;

  function structure(route = 'POST /v1/test', body: unknown = {}): StructureWriteRequest {
    return { caller: registrar, idempotency: idem(route, body) };
  }

  function staffOf(tenantId: string) {
    return { personId: randomUUID(), tenantIds: [tenantId] };
  }

  function catalogWrite(
    caller: { personId: string; tenantIds: readonly string[] },
    tenantId: string,
    body: unknown = {},
  ): CatalogWriteRequest {
    return { caller, tenantId, idempotency: idem('POST /v1/tenants/{tenantId}/test', body) };
  }

  async function hqHolder(roleCode: string): Promise<FakePerson> {
    const person = await registerFakePerson(api, keyStore, fakeEmail('hq-holder'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now())`,
        [HQ_TENANT_ID, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId: HQ_TENANT_ID,
      membershipId,
      roleCode,
      requestedBy: runbookA.personId,
      approvedBy: runbookB.personId,
      ...(roleCode === 'franchise_director' ? { secondApprovedBy: privacyOfficer.personId } : {}),
    });
    return person;
  }

  async function contextOf(person: FakePerson): Promise<TransactionContext> {
    const access = await loadCallerAccess(api.writer, person.personId);
    return staffContext(person.personId, access.tenantIds);
  }

  /** A franchise moved to `status` through the real lifecycle functions (task 15). */
  async function newFranchise(status: TenantStatus, countryCode: string): Promise<string> {
    tenantCounter += 1;
    const tenantId = await createNetworkTenant(
      DB,
      'franchise',
      HQ_TENANT_ID,
      `Example Franchise ${tenantCounter}`,
      'approved',
      countryCode,
    );
    // A current signed agreement listing the program, with a right in the
    // franchise's own country (task 20's commercial step of the gate).
    await signedAgreementFor(DB, tenantId, {
      programVersionIds: [PROGRAM_VERSION],
      countries: [countryCode],
    });
    // Every franchise precondition of contracting and activation (task 21).
    await lifecycleReadyFor(DB, tenantId);
    const steps: readonly TenantStatus[] =
      status === 'suspended'
        ? ['contracted', 'onboarding', 'active', 'suspended']
        : ['contracted', 'onboarding', 'active'];
    let from: TenantStatus = 'approved';
    for (const step of steps) {
      const { rows } = await withTransactionContext(api.writer, await contextOf(directorC), (tx) =>
        tx.execute<{ id: string }>(
          sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${step}, 'setup_step',
                                            'Example reason text')::text AS id`,
        ),
      );
      if (transitionRule(from, step)?.approval === 'two_person') {
        await withTransactionContext(api.writer, await contextOf(directorB), (tx) =>
          tx.execute(sql`SELECT core.approve_tenant_status_change(${rows[0]!.id}::uuid)`),
        );
      }
      from = step;
    }
    return tenantId;
  }

  /** A new intake of the program in a new 2099 session (one live entry per intake and market). */
  async function newIntake(): Promise<string> {
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099B',
      name: 'Example term 2099',
      startsOn: '2099-09-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    const intake = await createIntake(api.writer, structure(), {
      programVersionId: PROGRAM_VERSION,
      sessionId: session.value.id,
      applicationDeadline: '2099-08-01T00:00:00Z',
    });
    return intake.value.id;
  }

  /** A published entry written as the table owner, for states the API refuses to reach. */
  async function ownerPublishedEntry(
    tenantId: string,
    country: string,
    window: { from: string; to: string | null } = { from: '2020-01-01T00:00:00Z', to: null },
  ): Promise<string> {
    const id = randomUUID();
    const ownIntake = await newIntake();
    await asTableOwner((client) =>
      client.query(
        `INSERT INTO admissions.catalog_entries (tenant_id, id, program_version_id, intake_id,
           country_code, delivery_mode, published_from, published_to, status,
           program_authorization_id, created_by, published_by, published_at)
         VALUES ($1, $2, $3, $4, $5, 'online', $6, $7, 'published', $8, $9, $9, now())`,
        [
          tenantId,
          id,
          PROGRAM_VERSION,
          ownIntake,
          country,
          window.from,
          window.to,
          randomUUID(),
          randomUUID(),
        ],
      ),
    );
    return id;
  }

  async function publicIds(
    country?: string,
    filters: Omit<PublicCatalogListQuery, 'limit' | 'afterId' | 'country'> = {},
    limit = 20,
  ): Promise<string[]> {
    const ids: string[] = [];
    let afterId: string | undefined;
    for (;;) {
      const page = await listPublicCatalog(
        api.reader,
        {
          limit,
          ...filters,
          ...(afterId === undefined ? {} : { afterId }),
          ...(country === undefined ? {} : { country }),
        },
        () => new Date(),
        uncached,
      );
      ids.push(...page.items.map((item) => item.id));
      if (page.nextCursor === null) return ids;
      const bytes = Buffer.from(page.nextCursor, 'base64url').toString('hex');
      afterId = `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-${bytes.slice(12, 16)}-${bytes.slice(16, 20)}-${bytes.slice(20)}`;
    }
  }

  beforeAll(async () => {
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    ({ runbookA, runbookB } = await seedOperator(DB, api, keyStore));
    privacyOfficer = await hqHolder('privacy_officer');
    directorB = await hqHolder('franchise_director');
    directorC = await hqHolder('franchise_director');

    await asRefdataSync(async (client) => {
      for (const code of ['XP', 'XQ', 'XR', 'XS']) {
        await client.query(
          `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
           VALUES ($1, $2, 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
          [code, `Example Country ${code}`],
        );
        await client.query(
          `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
             residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
           VALUES ($1, $2, 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                   $3::jsonb, $4::jsonb)`,
          [randomUUID(), code, review(), signoffs()],
        );
      }
      // XP: a current authorization with recognition notes; XR: valid only
      // from 2099; XQ and XS: none.
      for (const [country, validFrom] of [
        ['XP', '2020-01-01T00:00:00Z'],
        ['XR', '2099-01-01T00:00:00Z'],
      ] as const) {
        const id = randomUUID();
        await client.query(
          `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
             delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
             approved_by, approval_ref, signoffs)
           VALUES ($1, $2, $3, 'online', $4, 'ce', $5, $6, 'test_fixture', 'fixture', $7::jsonb)`,
          [id, PROGRAM_VERSION, country, AWARDING_BODY, RECOGNITION, validFrom, signoffs()],
        );
        await client.query(
          `INSERT INTO compliance.program_authorization_locations
             (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
          [id],
        );
      }
    });
    franchiseXp = await newFranchise('active', 'XP');
    franchiseXq = await newFranchise('active', 'XQ');
    franchiseXr = await newFranchise('active', 'XR');

    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2099A',
      name: 'Example term 2099',
      startsOn: '2099-09-01',
      endsOn: '2099-12-31',
      timezone: 'UTC',
    });
    sessionId = session.value.id;
    const intake = await createIntake(api.writer, structure(), {
      programVersionId: PROGRAM_VERSION,
      sessionId,
      applicationDeadline: '2099-08-01T00:00:00Z',
    });
    intakeId = intake.value.id;
    await setSessionDate(api.writer, structure(), sessionId, 'registration_open', {
      at: '2099-06-01T00:00:00Z',
    });
    await setSessionDate(api.writer, structure(), sessionId, 'registration_close', {
      at: '2099-08-15T00:00:00Z',
    });

    // HQ's default fees for the program (DM-2): one approved version in force.
    const officer = randomUUID();
    const approver = randomUUID();
    const financeRequest = (personId: string): FinanceWriteRequest => ({
      caller: { personId, tenantIds: [HQ_TENANT_ID] },
      tenantId: HQ_TENANT_ID,
      idempotency: idem('POST /v1/tenants/{tenantId}/test', randomUUID()),
    });
    const schedule = await createFeeSchedule(api.writer, financeRequest(officer), {
      code: `catalog-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
      programId: PROGRAM,
    });
    const draft = await createFeeVersion(
      api.writer,
      financeRequest(officer),
      schedule.schedule.id,
      {
        effectiveFrom: '2020-01-01',
        currency: 'XTS',
        items: [
          {
            code: 'tuition',
            description: 'Example tuition',
            kind: 'tuition',
            amountMinor: '780000',
          },
          { code: 'royalty', description: 'Example royalty', kind: 'royalty', amountMinor: '1000' },
        ],
        installmentPlans: [],
      },
    );
    await stepFeeVersion(api.writer, financeRequest(officer), draft.version.id, {
      action: 'submit',
    });
    await stepFeeVersion(api.writer, financeRequest(approver), draft.version.id, {
      action: 'approve',
    });
  });

  afterAll(async () => {
    await Promise.all([api.close(), sealer.close()]);
  });

  describe('academic structure (CMS-SIS-03)', () => {
    it('lets only HQ staff write it: a franchise scope is refused by the database', async () => {
      const failure = await withTransactionContext(
        api.writer,
        { tenantIds: [franchiseXp], personId: randomUUID(), scopeAll: false },
        (tx) =>
          tx.execute(
            sql`INSERT INTO sis.academic_calendars (code, name) VALUES ('EXAMPLE-NOPE', 'Nope')`,
          ),
      ).catch((error: unknown) => error);
      expect(String((failure as Error).cause ?? failure)).toContain('sis.permission_denied');
      await expect(
        createCalendar(
          api.writer,
          { caller: staffOf(franchiseXp), idempotency: idem('POST /v1/academic-calendars') },
          { code: 'EXAMPLE-NOPE-2', name: 'Nope' },
        ),
      ).rejects.toMatchObject({ response: { code: 'sis.permission_denied' } });
    });

    it('returns the first result for a repeated key and records the actor from the context', async () => {
      const request = structure('POST /v1/academic-calendars', { code: 'EXAMPLE-REPEAT' });
      const first = await createCalendar(api.writer, request, {
        code: 'EXAMPLE-REPEAT',
        name: 'Example',
      });
      const second = await createCalendar(api.writer, request, {
        code: 'EXAMPLE-REPEAT',
        name: 'Example',
      });
      expect(second.outcome.replayed).toBe(true);
      expect(second.value.id).toBe(first.value.id);
      const { rows } = await withTransactionContext(
        api.reader,
        { tenantIds: [HQ_TENANT_ID], personId: registrar.personId, scopeAll: false },
        (tx) =>
          tx.execute<{ created_by: string }>(
            sql`SELECT created_by::text FROM sis.academic_calendars
                 WHERE id = ${first.value.id}::uuid`,
          ),
      );
      expect(rows[0]!.created_by).toBe(registrar.personId);
    });

    it('keeps key dates in order and refuses a stale or missing row version', async () => {
      await expect(
        setSessionDate(api.writer, structure(), sessionId, 'registration_close', {
          at: '2099-05-01T00:00:00Z',
          rowVersion: 1,
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.session_dates_out_of_order' } });
      await expect(
        setSessionDate(api.writer, structure(), sessionId, 'registration_close', {
          at: '2099-08-20T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.version_conflict' } });
      await expect(
        setSessionDate(api.writer, structure(), sessionId, 'registration_close', {
          at: '2099-08-20T00:00:00Z',
          rowVersion: 7,
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.version_conflict' } });
      const session = await readSession(api.reader, registrar, sessionId);
      expect(session.dates.map((date) => date.kind)).toEqual([
        'registration_open',
        'registration_close',
      ]);
    });

    it('nests sessions inside their parent and closes intakes before the session ends', async () => {
      const calendar = await createCalendar(api.writer, structure(), {
        code: 'EXAMPLE-NEST',
        name: 'Example',
      });
      const year = await createSession(api.writer, structure(), calendar.value.id, {
        sessionType: 'school_year',
        code: 'Y2099',
        name: 'Example year',
        startsOn: '2099-01-01',
        endsOn: '2099-12-31',
        timezone: 'Asia/Karachi',
      });
      await expect(
        createSession(api.writer, structure(), calendar.value.id, {
          parentId: year.value.id,
          sessionType: 'term',
          code: 'OUTSIDE',
          name: 'Example',
          startsOn: '2098-12-01',
          endsOn: '2099-02-01',
          timezone: 'Asia/Karachi',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.session_outside_parent' } });
      await expect(
        createSession(api.writer, structure(), calendar.value.id, {
          sessionType: 'term',
          code: 'BADZONE',
          name: 'Example',
          startsOn: '2099-01-01',
          endsOn: '2099-02-01',
          timezone: 'Example/Nowhere',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.timezone_unknown' } });
      await expect(
        createIntake(api.writer, structure(), {
          programVersionId: PROGRAM_VERSION,
          sessionId: year.value.id,
          applicationDeadline: '2100-01-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.deadline_after_session' } });
      await expect(
        createIntake(api.writer, structure(), {
          programVersionId: randomUUID(),
          sessionId: year.value.id,
          applicationDeadline: '2099-06-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.program_version_unknown' } });
    });

    it('changes an intake, an offering and a section only at the row version read', async () => {
      const intake = await createIntake(api.writer, structure(), {
        programVersionId: PROGRAM_VERSION,
        sessionId: (
          await createSession(
            api.writer,
            structure(),
            (await createCalendar(api.writer, structure(), { code: 'EXAMPLE-VERS', name: 'E' }))
              .value.id,
            {
              sessionType: 'term',
              code: 'T1',
              name: 'Example',
              startsOn: '2099-01-01',
              endsOn: '2099-06-30',
              timezone: 'UTC',
            },
          )
        ).value.id,
        applicationDeadline: '2099-01-01T00:00:00Z',
      });
      const changed = await updateIntake(api.writer, structure(), intake.value.id, {
        rowVersion: 1,
        capacity: 40,
      });
      expect(changed.value).toMatchObject({ capacity: 40, rowVersion: 2 });
      await expect(
        updateIntake(api.writer, structure(), intake.value.id, { rowVersion: 1, capacity: 50 }),
      ).rejects.toMatchObject({ response: { code: 'sis.version_conflict' } });

      const offering = await createOffering(api.writer, structure(), sessionId, {
        courseVersionId: COURSE_VERSION,
        deliveryMode: 'ai_live',
      });
      await expect(
        createOffering(api.writer, structure(), sessionId, {
          courseVersionId: COURSE_VERSION,
          deliveryMode: 'async',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.code_taken' } });
      await expect(
        updateOfferingCapacity(api.writer, structure(), offering.value.id, {
          rowVersion: 3,
          capacity: 10,
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.version_conflict' } });
      const section = await createSection(api.writer, structure(), offering.value.id, {
        code: 'A',
        language: 'en',
        timezone: 'UTC',
      });
      expect(section.value).toMatchObject({ code: 'A', capacity: null, rowVersion: 1 });
      await expect(
        createSection(api.writer, structure(), offering.value.id, {
          code: 'B',
          language: 'xx',
          timezone: 'UTC',
        }),
      ).rejects.toMatchObject({ response: { code: 'sis.language_unknown' } });
    });
  });

  describe('catalog entries (CMS-ADM-01, REG-01, REG-02)', () => {
    it('publishes an entry once the gate allows it and keeps the status timeline', async () => {
      const staff = staffOf(franchiseXp);
      const created = await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
        intakeId,
        countryCode: 'XP',
        deliveryMode: 'online',
        publishedFrom: '2020-01-01T00:00:00Z',
      });
      expect(created.entry).toMatchObject({
        status: 'draft',
        programVersionId: PROGRAM_VERSION,
        programAuthorizationId: null,
      });
      // Maker-checker (OPS-10): the drafter is refused, in the service and in
      // the database; another franchise admin publishes.
      await expect(
        publishCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), created.entry.id, {
          rowVersion: 1,
        }),
      ).rejects.toMatchObject({ response: { code: 'admissions.catalog_entry_self_publish' } });
      const selfUpdate = await withTransactionContext(
        api.writer,
        { tenantIds: [franchiseXp], personId: staff.personId, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE admissions.catalog_entries
                   SET status = 'published', program_authorization_id = ${randomUUID()}::uuid
                 WHERE id = ${created.entry.id}::uuid`,
          ),
      ).catch((error: unknown) => error);
      expect(String((selfUpdate as Error).cause ?? selfUpdate)).toContain(
        'admissions.catalog_entry_self_publish',
      );
      const admin = staffOf(franchiseXp);
      const published = await publishCatalogEntry(
        api.writer,
        catalogWrite(admin, franchiseXp),
        created.entry.id,
        { rowVersion: 1 },
      );
      expect(published.entry.status).toBe('published');
      expect(published.entry.programAuthorizationId).not.toBeNull();
      await expect(
        createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
          intakeId,
          countryCode: 'XP',
          deliveryMode: 'online',
          publishedFrom: '2020-01-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'admissions.catalog_entry_exists' } });

      const { rows } = await withTransactionContext(
        api.reader,
        { tenantIds: [franchiseXp], personId: staff.personId, scopeAll: false },
        (tx) =>
          tx.execute<{ from_status: string | null; to_status: string; actor_id: string }>(
            sql`SELECT from_status, to_status, actor_id::text FROM admissions.status_history
                 WHERE entity_id = ${created.entry.id}::uuid ORDER BY effective_at, id`,
          ),
      );
      expect(rows).toEqual([
        { from_status: null, to_status: 'draft', actor_id: staff.personId },
        { from_status: 'draft', to_status: 'published', actor_id: admin.personId },
      ]);

      // A published entry never changes, even through the table grants.
      const edit = await withTransactionContext(
        api.writer,
        { tenantIds: [franchiseXp], personId: staff.personId, scopeAll: false },
        (tx) =>
          tx.execute(
            sql`UPDATE admissions.catalog_entries SET published_from = '2021-01-01T00:00:00Z'
                 WHERE id = ${created.entry.id}::uuid`,
          ),
      ).catch((error: unknown) => error);
      expect(String((edit as Error).cause ?? edit)).toContain(
        'admissions.catalog_entry_not_editable',
      );
    });

    it('refuses and audits publication of a program not authorized in the country', async () => {
      const staff = staffOf(franchiseXq);
      const created = await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXq), {
        intakeId,
        countryCode: 'XQ',
        deliveryMode: 'online',
        publishedFrom: '2020-01-01T00:00:00Z',
      });
      await expect(
        publishCatalogEntry(
          api.writer,
          catalogWrite(staffOf(franchiseXq), franchiseXq),
          created.entry.id,
          {
            rowVersion: 1,
          },
        ),
      ).rejects.toMatchObject({ response: { code: 'compliance.program_not_authorized' } });
      const { rows } = await sealer.writerPool.query<{ count: string }>(
        `SELECT count(*) FROM audit.events
          WHERE action = 'compliance.enrollment.denied' AND tenant_id = $1
            AND reason_code = 'compliance.program_not_authorized'`,
        [franchiseXq],
      );
      expect(Number(rows[0]!.count)).toBeGreaterThan(0);
    });

    it('lets a franchise market only in its own country', async () => {
      await expect(
        createCatalogEntry(api.writer, catalogWrite(staffOf(franchiseXp), franchiseXp), {
          intakeId,
          countryCode: 'XQ',
          deliveryMode: 'online',
          publishedFrom: '2020-01-01T00:00:00Z',
        }),
      ).rejects.toMatchObject({ response: { code: 'admissions.market_country_mismatch' } });
    });

    it("never shows another tenant's entry to franchise staff (404)", async () => {
      const own = await createCatalogEntry(
        api.writer,
        catalogWrite(staffOf(franchiseXr), franchiseXr),
        {
          intakeId,
          countryCode: 'XR',
          deliveryMode: 'online',
          publishedFrom: '2020-01-01T00:00:00Z',
        },
      );
      const intruder = staffOf(franchiseXq);
      await expect(
        readCatalogEntry(api.reader, intruder, franchiseXr, own.entry.id),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        withdrawCatalogEntry(api.writer, catalogWrite(intruder, franchiseXr), own.entry.id, {
          rowVersion: 1,
          reasonCode: 'error',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await listCatalogEntries(api.reader, intruder, franchiseXr, { limit: 50 })).toEqual(
        [],
      );
    });

    it('lists the intakes still open for applications', async () => {
      const items = await listMarketableIntakes(api.reader, staffOf(franchiseXp), { limit: 100 });
      expect(items.find((item) => item.intakeId === intakeId)).toMatchObject({
        programCode: 'EX-CERT',
        versionNo: 2,
        sessionName: 'Example term 2099',
      });
    });

    it('keeps the tenant wall on catalog entries and their timeline', async () => {
      const other = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Other');
      for (const [table, updateColumn] of [
        ['admissions.catalog_entries', 'published_from'],
        ['admissions.status_history', 'to_status'],
      ] as const) {
        const violations = await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: franchiseXp,
          other,
          updateColumn,
          readers: ['app_api'],
        });
        expect({ table, violations }).toEqual({ table, violations: [] });
      }
    });
  });

  describe('public catalog (CMS-ADM-01, HEF-03, Decisions 16)', () => {
    let openEntry: string;

    beforeAll(async () => {
      const staff = staffOf(franchiseXp);
      const page = await listCatalogEntries(api.reader, staff, franchiseXp, {
        limit: 50,
        status: 'published',
      });
      openEntry =
        page[0]?.id ??
        (
          await publishCatalogEntry(
            api.writer,
            catalogWrite(staffOf(franchiseXp), franchiseXp),
            (
              await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
                intakeId,
                countryCode: 'XP',
                deliveryMode: 'online',
                publishedFrom: '2020-01-01T00:00:00Z',
              })
            ).entry.id,
            { rowVersion: 1 },
          )
        ).entry.id;
    });

    it('shows the catalog version, effective date, fees and the recognition text exactly as authorized', async () => {
      const entry = await readPublicCatalogEntry(api.reader, openEntry, () => new Date(), uncached);
      expect(entry).toMatchObject({
        id: openEntry,
        tenantId: franchiseXp,
        title: 'Example Certificate in Digital Skills (pilot placeholder)',
        catalogVersion: 2,
        effectiveFrom: '2027-09-01',
        durationMonths: 6,
        countryCode: 'XP',
        openForApplications: true,
        closedReason: null,
        recognition: { awardingBody: AWARDING_BODY, recognitionNotes: RECOGNITION },
        intake: {
          intakeId,
          startsOn: '2099-09-01',
          applicationDeadline: '2099-08-01T00:00:00.000Z',
        },
      });
      // Student-facing prices only; the royalty is the franchise's, never shown.
      expect(entry.fees).toEqual([
        {
          kind: 'tuition',
          code: 'tuition',
          description: 'Example tuition',
          amountMinor: '780000',
          currency: 'XTS',
        },
      ]);
      expect(entry.entryCriteria.map((criterion) => criterion.kind)).toEqual([
        'academic',
        'language',
        'age',
      ]);
      expect(entry.outcomes.map((outcome) => outcome.code)).toEqual(['PLO1', 'PLO2']);
      expect(entry.courses.map((course) => course.code)).toEqual(['EX101', 'EX102']);
      expect(entry.deadlines.map((deadline) => deadline.kind)).toEqual([
        'registration_open',
        'registration_close',
      ]);
      expect(await publicIds('XP')).toContain(openEntry);
    });

    it('never shows a program not authorized for the franchise country', async () => {
      const hidden = await ownerPublishedEntry(franchiseXq, 'XQ');
      expect(await publicIds()).not.toContain(hidden);
      await expect(
        readPublicCatalogEntry(api.reader, hidden, () => new Date(), uncached),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('marks a program without a current approved authorization not open, without recognition text', async () => {
      const closed = await ownerPublishedEntry(franchiseXr, 'XR');
      const entry = await readPublicCatalogEntry(api.reader, closed, () => new Date(), uncached);
      expect(entry).toMatchObject({
        openForApplications: false,
        closedReason: 'authorization_not_current',
        recognition: null,
      });
    });

    it('hides unpublished, withdrawn and expired entries', async () => {
      const staff = staffOf(franchiseXp);
      const market = {
        countryCode: 'XP',
        deliveryMode: 'online',
        publishedFrom: '2020-01-01T00:00:00Z',
      } as const;
      const created = await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
        intakeId: await newIntake(),
        ...market,
      });
      const live = (
        await publishCatalogEntry(
          api.writer,
          catalogWrite(staffOf(franchiseXp), franchiseXp),
          created.entry.id,
          {
            rowVersion: 1,
          },
        )
      ).entry;
      expect(await publicIds('XP')).toContain(live.id);
      const withdrawn = await withdrawCatalogEntry(
        api.writer,
        catalogWrite(staff, franchiseXp),
        live.id,
        { rowVersion: live.rowVersion, reasonCode: 'replaced' },
      );
      expect(withdrawn.entry.status).toBe('withdrawn');
      const draft = await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
        intakeId: await newIntake(),
        ...market,
      });
      const expired = await ownerPublishedEntry(franchiseXp, 'XP', {
        from: '2020-01-01T00:00:00Z',
        to: '2021-01-01T00:00:00Z',
      });
      const future = await ownerPublishedEntry(franchiseXp, 'XP', {
        from: '2099-01-01T00:00:00Z',
        to: null,
      });
      const ids = await publicIds();
      for (const id of [live.id, draft.entry.id, expired, future]) expect(ids).not.toContain(id);
    });

    it('shows the program subject HQ set (task 22b)', async () => {
      const entry = await readPublicCatalogEntry(api.reader, openEntry, () => new Date(), uncached);
      expect(entry.program).toMatchObject({
        level: 'ce',
        subject: { code: 'digital_skills', name: 'Example Subject Digital Skills' },
      });
    });

    it('filters by level, subject, delivery mode and program-name words before paging (task 22b)', async () => {
      // A second open entry of the same program in the same market, so a
      // filtered list spans two pages of one entry each.
      const staff = staffOf(franchiseXp);
      const second = (
        await publishCatalogEntry(
          api.writer,
          catalogWrite(staffOf(franchiseXp), franchiseXp),
          (
            await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
              intakeId: await newIntake(),
              countryCode: 'XP',
              deliveryMode: 'online',
              publishedFrom: '2020-01-01T00:00:00Z',
            })
          ).entry.id,
          { rowVersion: 1 },
        )
      ).entry.id;
      const both = [openEntry, second];
      const matches = async (
        filters: Omit<PublicCatalogListQuery, 'limit' | 'afterId' | 'country'>,
      ) => {
        const ids = await publicIds('XP', filters, 1);
        return both.filter((id) => ids.includes(id));
      };
      // Pages of one entry: the cursor follows the filtered rows, so both
      // matches arrive, each once.
      const paged = await publicIds('XP', { levels: ['ce'] }, 1);
      expect(paged.filter((id) => both.includes(id))).toHaveLength(2);
      expect(new Set(paged).size).toBe(paged.length);
      expect(await matches({ levels: ['ce', 'pg'] })).toEqual(both);
      expect(await matches({ levels: ['pg', 'ug'] })).toEqual([]);
      expect(await matches({ subjects: ['digital_skills'] })).toEqual(both);
      expect(await matches({ subjects: ['example_business', 'unknown_subject'] })).toEqual([]);
      expect(await matches({ modes: ['online'] })).toEqual(both);
      expect(await matches({ modes: ['hybrid', 'support_centre'] })).toEqual([]);
      // Each word matches the start of a word of the name; every word must match.
      expect(await matches({ words: ['digi'] })).toEqual(both);
      expect(await matches({ words: ['skills', 'example'] })).toEqual(both);
      expect(await matches({ words: ['digital', 'business'] })).toEqual([]);
      expect(await matches({ words: ['igital'] })).toEqual([]);
      expect(
        await matches({
          levels: ['ce'],
          subjects: ['digital_skills'],
          modes: ['online'],
          words: ['cert'],
        }),
      ).toEqual(both);
      // A word with tsquery syntax never reaches tsquery: it matches nothing.
      expect(await matches({ words: ['digi:*|x'] })).toEqual([]);
      expect(await matches({ words: [] })).toEqual([]);
      const none = await listPublicCatalog(
        api.reader,
        { limit: 20, subjects: ['unknown_subject'] },
        () => new Date(),
        uncached,
      );
      expect(none).toEqual({ items: [], nextCursor: null });
    });

    it('lists only markets with an entry the public list shows, and subjects with a program (task 22b)', async () => {
      await ownerPublishedEntry(franchiseXq, 'XQ');
      await ownerPublishedEntry(franchiseXr, 'XR');
      const filters = await readPublicCatalogFilters(api.reader, () => new Date(), uncached);
      // XP is open, XR shown but not open; XQ's entries are never shown.
      expect(filters.countries).toEqual(expect.arrayContaining(['XP', 'XR']));
      expect(filters.countries).not.toContain('XQ');
      expect(filters.countries).toEqual([...filters.countries].sort());
      expect(filters.subjects).toContainEqual({
        code: 'digital_skills',
        name: 'Example Subject Digital Skills',
      });
      // A subject no shown entry belongs to is not offered.
      expect(filters.subjects.map((subject) => subject.code)).not.toContain('example_business');
    });

    it('searches program names through the name-search index (task 22b, D3 EXPLAIN rule)', async () => {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        // The same expression as findProgramVersionIds() (program-facts.ts).
        const { rows } = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT p.id FROM curriculum.programs p
            WHERE to_tsvector('simple'::regconfig, p.name)
                  @@ to_tsquery('simple'::regconfig, 'digi:*')`,
        );
        expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
          'programs_name_search_idx',
        );
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });

    it('refuses filter values outside the allow-list in the database reader too (task 22b)', async () => {
      const anonymous = { tenantIds: [], personId: null, scopeAll: false };
      for (const call of [
        sql`SELECT * FROM admissions.search_published_catalog_entries(NULL, NULL, ARRAY['campus'], NULL, 10)`,
        sql`SELECT * FROM admissions.search_published_catalog_entries(NULL, NULL, ARRAY[]::text[], NULL, 10)`,
        sql`SELECT * FROM admissions.search_published_catalog_entries(NULL, ARRAY[NULL]::uuid[], NULL, NULL, 10)`,
        sql`SELECT * FROM admissions.search_published_catalog_entries('xp', NULL, NULL, NULL, 10)`,
        sql`SELECT * FROM admissions.search_published_catalog_entries(NULL, NULL, NULL, NULL, 500)`,
      ]) {
        const failure = await withTransactionContext(api.reader, anonymous, (tx) =>
          tx.execute(call),
        ).catch((error: unknown) => error);
        expect(String((failure as Error).cause ?? failure)).toMatch(
          /admissions\.(filter_invalid|country_invalid|page_size)/,
        );
      }
    });

    it('refuses a page size above the cap in the database reader too', async () => {
      const failure = await withTransactionContext(
        api.reader,
        { tenantIds: [], personId: null, scopeAll: false },
        (tx) =>
          tx.execute(sql`SELECT * FROM admissions.published_catalog_entries(NULL, NULL, 500)`),
      ).catch((error: unknown) => error);
      expect(String((failure as Error).cause ?? failure)).toContain('admissions.page_size');
    });

    it('gives an anonymous context no tenant-owned row: only the public readers', async () => {
      const { rows } = await withTransactionContext(
        api.reader,
        { tenantIds: [], personId: null, scopeAll: false },
        (tx) => tx.execute<{ count: string }>(sql`SELECT count(*) FROM admissions.catalog_entries`),
      );
      expect(Number(rows[0]!.count)).toBe(0);
    });
  });

  // The public catalog read model (task 22c, option A of PR #87; D3, D19).
  describe('public catalog read model (task 22c)', () => {
    const anonymous = { tenantIds: [], personId: null, scopeAll: false };

    async function listed(entryId: string): Promise<boolean> {
      const { rows } = await withTransactionContext(api.reader, anonymous, (tx) =>
        tx.execute<{ count: string }>(
          sql`SELECT count(*) FROM admissions.public_catalog_listings
               WHERE entry_id = ${entryId}::uuid`,
        ),
      );
      return Number(rows[0]!.count) === 1;
    }

    /** A new published entry of franchise XP, through the service (maker-checker). */
    async function publishedEntry(): Promise<{ id: string; rowVersion: number }> {
      const staff = staffOf(franchiseXp);
      const created = await createCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), {
        intakeId: await newIntake(),
        countryCode: 'XP',
        deliveryMode: 'online',
        publishedFrom: '2020-01-01T00:00:00Z',
      });
      expect(await listed(created.entry.id)).toBe(false);
      const published = await publishCatalogEntry(
        api.writer,
        catalogWrite(staffOf(franchiseXp), franchiseXp),
        created.entry.id,
        { rowVersion: 1 },
      );
      return { id: published.entry.id, rowVersion: published.entry.rowVersion };
    }

    it('adds a listing in the publishing transaction and removes it in the withdrawing one', async () => {
      const entry = await publishedEntry();
      expect(await listed(entry.id)).toBe(true);
      const { rows } = await withTransactionContext(api.reader, anonymous, (tx) =>
        tx.execute<Record<string, string | null>>(
          sql`SELECT tenant_id::text, program_version_id::text, country_code, delivery_mode
                FROM admissions.public_catalog_listings WHERE entry_id = ${entry.id}::uuid`,
        ),
      );
      expect(rows[0]).toEqual({
        tenant_id: franchiseXp,
        program_version_id: PROGRAM_VERSION,
        country_code: 'XP',
        delivery_mode: 'online',
      });

      // Same transaction: the withdrawal's own transaction no longer sees the
      // listing, and a rollback keeps it.
      const staff = staffOf(franchiseXp);
      const rolledBack = await withTransactionContext(
        api.writer,
        { tenantIds: [franchiseXp], personId: staff.personId, scopeAll: false },
        async (tx) => {
          await tx.execute(
            sql`UPDATE admissions.catalog_entries
                   SET status = 'withdrawn', withdrawal_reason_code = 'error'
                 WHERE id = ${entry.id}::uuid`,
          );
          const inside = await tx.execute<{ count: string }>(
            sql`SELECT count(*) FROM admissions.public_catalog_listings
                 WHERE entry_id = ${entry.id}::uuid`,
          );
          expect(Number(inside.rows[0]!.count)).toBe(0);
          throw new Error('roll back');
        },
      ).catch((error: unknown) => error);
      expect(String(rolledBack)).toContain('roll back');
      expect(await listed(entry.id)).toBe(true);

      await withdrawCatalogEntry(api.writer, catalogWrite(staff, franchiseXp), entry.id, {
        rowVersion: entry.rowVersion,
        reasonCode: 'no_longer_offered',
      });
      expect(await listed(entry.id)).toBe(false);
      expect(await publicIds('XP')).not.toContain(entry.id);
    });

    it('holds published entries only: no draft and no ended window', async () => {
      const draft = await createCatalogEntry(
        api.writer,
        catalogWrite(staffOf(franchiseXp), franchiseXp),
        {
          intakeId: await newIntake(),
          countryCode: 'XP',
          deliveryMode: 'online',
          publishedFrom: '2020-01-01T00:00:00Z',
        },
      );
      const ended = await ownerPublishedEntry(franchiseXp, 'XP', {
        from: '2020-01-01T00:00:00Z',
        to: '2021-01-01T00:00:00Z',
      });
      expect(await listed(draft.entry.id)).toBe(false);
      expect(await listed(ended)).toBe(false);
      const { rows } = await withTransactionContext(api.reader, anonymous, (tx) =>
        tx.execute<{ count: string }>(
          sql`SELECT count(*) FROM admissions.public_catalog_listings l
               WHERE (l.published_to IS NOT NULL AND l.published_to <= now())`,
        ),
      );
      expect(Number(rows[0]!.count)).toBe(0);
    });

    it('lets no tenant and no app role write the read model', async () => {
      const entry = await publishedEntry();
      const staff = { tenantIds: [franchiseXp], personId: randomUUID(), scopeAll: false };
      for (const statement of [
        sql`INSERT INTO admissions.public_catalog_listings (entry_id, tenant_id,
              program_version_id, intake_id, country_code, delivery_mode,
              program_authorization_id, published_from)
            VALUES (${randomUUID()}::uuid, ${franchiseXq}::uuid, ${PROGRAM_VERSION}::uuid,
                    ${intakeId}::uuid, 'XQ', 'online', ${randomUUID()}::uuid, now())`,
        sql`UPDATE admissions.public_catalog_listings SET country_code = 'XQ'
             WHERE entry_id = ${entry.id}::uuid`,
        sql`DELETE FROM admissions.public_catalog_listings WHERE entry_id = ${entry.id}::uuid`,
        sql`SELECT admissions.refresh_public_catalog_listing(${franchiseXp}::uuid,
                                                            ${entry.id}::uuid)`,
        sql`SELECT admissions.reconcile_public_catalog_listings(10)`,
      ]) {
        const failure = await withTransactionContext(api.writer, staff, (tx) =>
          tx.execute(statement),
        ).catch((error: unknown) => error);
        expect(String((failure as Error).cause ?? failure)).toContain('permission denied');
      }
      const worker = createTestClients('app_worker', DB);
      try {
        const failure = await worker.writerPool
          .query('DELETE FROM admissions.public_catalog_listings')
          .catch((error: unknown) => error);
        expect(String(failure)).toContain('permission denied');
      } finally {
        await worker.close();
      }
      expect(await listed(entry.id)).toBe(true);
    });

    it('repairs and backfills the read model idempotently (the worker)', async () => {
      const missing = await publishedEntry();
      const withdrawn = await publishedEntry();
      // Drift the read model as its owner: a missing listing (an entry
      // published before the read model existed), a changed one and the
      // listing of a withdrawn entry.
      const changed = await publishedEntry();
      await withdrawCatalogEntry(
        api.writer,
        catalogWrite(staffOf(franchiseXp), franchiseXp),
        withdrawn.id,
        { rowVersion: withdrawn.rowVersion, reasonCode: 'error' },
      );
      const owner = await connect(MIGRATOR_ROLE, DB);
      try {
        await owner.query('DELETE FROM admissions.public_catalog_listings WHERE entry_id = $1', [
          missing.id,
        ]);
        await owner.query(
          `UPDATE admissions.public_catalog_listings SET delivery_mode = 'hybrid'
            WHERE entry_id = $1`,
          [changed.id],
        );
        await owner.query(
          `INSERT INTO admissions.public_catalog_listings (entry_id, tenant_id,
             program_version_id, intake_id, country_code, delivery_mode,
             program_authorization_id, published_from)
           VALUES ($1, $2, $3, $4, 'XP', 'online', $5, '2020-01-01T00:00:00Z')`,
          [withdrawn.id, franchiseXp, PROGRAM_VERSION, intakeId, randomUUID()],
        );
      } finally {
        await owner.end();
      }
      expect(await listed(missing.id)).toBe(false);
      expect(await listed(withdrawn.id)).toBe(true);

      const worker = createTestClients('app_worker', DB);
      try {
        expect(await reconcileCatalogListings(worker.writerPool, 2)).toBeGreaterThanOrEqual(3);
        // Again: nothing left to change.
        expect(await reconcileCatalogListings(worker.writerPool)).toBe(0);
      } finally {
        await worker.close();
      }
      expect(await listed(missing.id)).toBe(true);
      expect(await listed(withdrawn.id)).toBe(false);
      const { rows } = await withTransactionContext(api.reader, anonymous, (tx) =>
        tx.execute<{ delivery_mode: string }>(
          sql`SELECT delivery_mode FROM admissions.public_catalog_listings
               WHERE entry_id = ${changed.id}::uuid`,
        ),
      );
      expect(rows[0]?.delivery_mode).toBe('online');
      expect(await publicIds('XP')).toEqual(expect.arrayContaining([missing.id, changed.id]));
    });

    it('searches the read model through its indexes, never the tenant table (D3 EXPLAIN rule)', async () => {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const plan = async (where: string): Promise<string> => {
          const { rows } = await client.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN SELECT l.entry_id FROM admissions.public_catalog_listings l
              WHERE ${where} AND l.published_from <= now()
                AND (l.published_to IS NULL OR l.published_to > now())
              ORDER BY l.entry_id LIMIT 21`,
          );
          return rows.map((row) => row['QUERY PLAN']).join('\n');
        };
        for (const [where, index] of [
          ["l.country_code = 'XP'", 'public_catalog_listings_country_idx'],
          [
            `l.program_version_id = ANY ('{${PROGRAM_VERSION}}'::uuid[])`,
            'public_catalog_listings_program_idx',
          ],
          ["l.delivery_mode = 'hybrid'", 'public_catalog_listings_mode_idx'],
        ] as const) {
          const text = await plan(where);
          expect(text).toContain(index);
          expect(text).not.toContain('catalog_entries');
        }
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });
  });
});
