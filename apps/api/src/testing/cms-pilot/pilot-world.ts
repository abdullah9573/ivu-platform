import { randomUUID } from 'node:crypto';
import type { TenantStatus } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import { transitionRule } from '../../modules/tenancy/index.js';
import { signedAgreementFor } from '../../platform/db/testing/agreement-fixtures.js';
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import { createNetworkTenant } from '../../platform/db/testing/identity-fixtures.js';
import { lifecycleReadyFor } from '../../platform/db/testing/onboarding-fixtures.js';
import { connect } from '../../platform/db/testing/test-database.js';
import { HQ_TENANT_ID, loadCallerAccess, withTransactionContext } from '../../platform/index.js';
import type { PilotApp } from './pilot-app.js';
import { expectCall, staffMember, staffToken, type PilotStaff } from './pilot-people.js';

// The world the CMS pilot journey starts in (Milestone 1 task 68): the
// pilot country's launch approval and program authorization (REG-01,
// REG-02, HEF-01; reference data, written as the sync writes them), one
// active franchise with a signed agreement (FMS-05 to FMS-08; the
// franchise suites cover its routes, so its setup uses their fixtures),
// HQ's intake built by the registrar and a catalog entry the franchise
// publishes, both through the API (CMS-ADM-01). Countries are ISO
// user-assigned codes; every value is fake.

/** The pilot market (an ISO user-assigned code). */
export const PILOT_COUNTRY = 'XP';
const SIGNATORIES = ['academic_board', 'registrar', 'legal_counsel'].concat([
  'security_officer',
  'franchise_director',
]);

/** HQ's people of the journey, each with the role the SRS gives them. */
export interface PilotHq {
  readonly directorA: PilotStaff;
  readonly directorB: PilotStaff;
  readonly admissionsOfficer: PilotStaff;
  readonly registrar: PilotStaff;
}

/** The world of one journey. */
export interface PilotWorld {
  readonly hq: PilotHq;
  readonly franchise: string;
  readonly counsellor: PilotStaff;
  readonly franchiseAdmin: PilotStaff;
  readonly authorizationId: string;
  readonly sessionId: string;
  readonly intakeId: string;
  readonly catalogEntryId: string;
}

/** The country's approved launch and the program's authorization, as the sync writes them. */
async function authorizePilotCountry(pilot: PilotApp): Promise<string> {
  const authorizationId = randomUUID();
  const signoffs = JSON.stringify(
    SIGNATORIES.map((role, index) => ({
      role,
      signatory: `fixture_signatory_${'abcde'[index]}`,
      signed_on: '2026-12-20',
    })),
  );
  const sync = await connect('app_refdata_sync', pilot.db);
  try {
    await sync.query('BEGIN');
    await sync.query(
      `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
       VALUES ($1, 'Example Country P', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
      [PILOT_COUNTRY],
    );
    await sync.query(
      `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
         delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
         approved_by, approval_ref, signoffs)
       VALUES ($1, $2, $3, 'online', 'Imperial Virtual University', 'ce', 'Example note',
               '2020-01-01T00:00:00Z', 'test_fixture', 'fixture', $4::jsonb)`,
      [authorizationId, FIXTURE_PROGRAM_VERSION, PILOT_COUNTRY, signoffs],
    );
    await sync.query(
      `INSERT INTO compliance.program_authorization_locations
         (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
      [authorizationId],
    );
    await sync.query('COMMIT');
  } catch (error) {
    await sync.query('ROLLBACK');
    throw error;
  } finally {
    await sync.end();
  }
  return authorizationId;
}

/** Adds a newer, blocked policy version: the country may no longer sell (REG-01 denial drill). */
export async function blockPilotCountry(pilot: PilotApp): Promise<void> {
  const sync = await connect('app_refdata_sync', pilot.db);
  try {
    await sync.query(
      `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
         residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
       SELECT $1, $2, max(version_no) + 1, 'blocked', 'none', current_date, 'test_fixture',
              'fixture', '[]'::jsonb, '[]'::jsonb
         FROM compliance.country_policies WHERE country_code = $2`,
      [randomUUID(), PILOT_COUNTRY],
    );
  } finally {
    await sync.end();
  }
}

/** Requests a lifecycle step as `by` and, where FMS-08 needs one, approves it as `second`. */
async function stepFranchise(
  pilot: PilotApp,
  hq: PilotHq,
  tenantId: string,
  from: TenantStatus,
  to: TenantStatus,
): Promise<void> {
  const as = async <T>(person: PilotStaff, query: ReturnType<typeof sql>) => {
    const access = await loadCallerAccess(pilot.api.writer, person.personId);
    return withTransactionContext(
      pilot.api.writer,
      { tenantIds: access.tenantIds, personId: person.personId, scopeAll: false },
      (tx) => tx.execute<T & Record<string, unknown>>(query),
    );
  };
  const change = await as<{ id: string }>(
    hq.directorA,
    sql`SELECT core.set_tenant_status(${tenantId}::uuid, ${to}, 'setup_step',
                                      'Example reason text')::text AS id`,
  );
  if (transitionRule(from, to)?.approval === 'two_person') {
    await as(
      hq.directorB,
      sql`SELECT core.approve_tenant_status_change(${change.rows[0]!.id}::uuid)`,
    );
  }
}

async function hqPeople(pilot: PilotApp): Promise<PilotHq> {
  const privacy = await staffMember(pilot, HQ_TENANT_ID, 'privacy_officer');
  const second = { secondApprovedBy: privacy.personId };
  return {
    directorA: await staffMember(pilot, HQ_TENANT_ID, 'franchise_director', second),
    directorB: await staffMember(pilot, HQ_TENANT_ID, 'franchise_director', second),
    admissionsOfficer: await staffMember(pilot, HQ_TENANT_ID, 'admissions_officer'),
    registrar: await staffMember(pilot, HQ_TENANT_ID, 'registrar'),
  };
}

async function activeFranchise(pilot: PilotApp, hq: PilotHq): Promise<string> {
  const franchise = await createNetworkTenant(
    pilot.db,
    'franchise',
    HQ_TENANT_ID,
    'Example Pilot Franchise',
    'approved',
    PILOT_COUNTRY,
  );
  await signedAgreementFor(pilot.db, franchise, {
    programVersionIds: [FIXTURE_PROGRAM_VERSION],
    countries: [PILOT_COUNTRY],
    exclusivity: 'non_exclusive',
  });
  await lifecycleReadyFor(pilot.db, franchise);
  await stepFranchise(pilot, hq, franchise, 'approved', 'contracted');
  await stepFranchise(pilot, hq, franchise, 'contracted', 'onboarding');
  await stepFranchise(pilot, hq, franchise, 'onboarding', 'active');
  return franchise;
}

/** HQ's registrar builds a calendar, a term and the fixture program's intake (task 22). */
async function pilotIntake(
  pilot: PilotApp,
  registrar: PilotStaff,
): Promise<{ sessionId: string; intakeId: string }> {
  const post = async (url: string, body: unknown) =>
    expectCall<{ id: string }>(201, pilot, 'POST', url, await staffToken(pilot, registrar), {
      body,
    });
  const calendar = await post('/v1/academic-calendars', {
    code: `CAL-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: 'Example pilot calendar',
  });
  const session = await post(`/v1/academic-calendars/${calendar.id}/sessions`, {
    sessionType: 'term',
    code: 'T2099P',
    name: 'Example pilot term 2099',
    startsOn: '2099-09-01',
    endsOn: '2099-12-31',
    timezone: 'UTC',
  });
  const intake = await post('/v1/intakes', {
    programVersionId: FIXTURE_PROGRAM_VERSION,
    sessionId: session.id,
    applicationDeadline: '2099-08-01T00:00:00Z',
  });
  return { sessionId: session.id, intakeId: intake.id };
}

/** HQ's director suspends the franchise through the API (FMS-08; the denial drill). */
export async function suspendFranchise(
  pilot: PilotApp,
  hq: PilotHq,
  tenantId: string,
): Promise<void> {
  await expectCall(
    201,
    pilot,
    'POST',
    `/v1/franchises/${tenantId}/suspend`,
    await staffToken(pilot, hq.directorA),
    { body: { reasonCode: 'compliance_review', reason: 'Example reason text' } },
  );
}

/** The counsellor drafts the catalog entry and the franchise admin publishes it (task 22). */
async function publishEntry(
  pilot: PilotApp,
  world: Omit<PilotWorld, 'catalogEntryId'>,
): Promise<string> {
  const base = `/v1/tenants/${world.franchise}/catalog-entries`;
  const draft = await expectCall<{ id: string; rowVersion: number }>(
    201,
    pilot,
    'POST',
    base,
    await staffToken(pilot, world.counsellor),
    {
      body: {
        intakeId: world.intakeId,
        countryCode: PILOT_COUNTRY,
        deliveryMode: 'online',
        publishedFrom: new Date(Date.now() - 60_000).toISOString(),
      },
    },
  );
  await expectCall(
    200,
    pilot,
    'POST',
    `${base}/${draft.id}/publish`,
    await staffToken(pilot, world.franchiseAdmin),
    { body: { rowVersion: draft.rowVersion } },
  );
  return draft.id;
}

/** Builds the world: HQ people, the authorized market, an active franchise and its entry. */
export async function pilotWorld(pilot: PilotApp): Promise<PilotWorld> {
  const authorizationId = await authorizePilotCountry(pilot);
  const hq = await hqPeople(pilot);
  const franchise = await activeFranchise(pilot, hq);
  const counsellor = await staffMember(pilot, franchise, 'counsellor');
  const franchiseAdmin = await staffMember(pilot, franchise, 'franchise_admin');
  await pilot.syncGrants();
  const structure = await pilotIntake(pilot, hq.registrar);
  const world = { hq, franchise, counsellor, franchiseAdmin, authorizationId, ...structure };
  return { ...world, catalogEntryId: await publishEntry(pilot, world) };
}
