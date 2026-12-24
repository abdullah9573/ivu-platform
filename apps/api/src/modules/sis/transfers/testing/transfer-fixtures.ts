import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import {
  MIGRATOR_ROLE,
  idempotencyRequestHash,
  type IdempotencyRequest,
} from '../../../../platform/index.js';
import { connect, type ScratchDatabase } from '../../../../platform/db/testing/test-database.js';

// Constants and database helpers of the student transfer specs (Milestone 1
// task 30): fake values only; the owner reads and writes are test-only.

export const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
const EX101_V1 = '019b2a01-0000-7000-8000-000000000302';
const EX102_V1 = '019b2a01-0000-7000-8000-000000000312';
const AWARDING_BODY = 'Imperial Virtual University';
export const DAY = 24 * 60 * 60 * 1000;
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
const SIGNATORY_ROLES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];

export const REQUEST = 'POST /v1/transfers';
export const APPROVE = 'POST /v1/transfers/:transferId/approval';
export const REJECT = 'POST /v1/transfers/:transferId/rejection';
export const ACCEPT = 'POST /v1/tenants/:tenantId/transfers/:transferId/acceptance';
export const DECLINE = 'POST /v1/tenants/:tenantId/transfers/:transferId/decline';
export const COMMENT = 'POST /v1/tenants/:tenantId/transfers/:transferId/comment';
export const ADD = 'POST /v1/students/:studentId/course-enrollments';
export const OVERRIDE = 'POST /v1/students/:studentId/enrollment-overrides';

export function daysFromNow(days: number): string {
  return new Date(Date.now() + days * DAY).toISOString();
}

function signoffs(): string {
  return JSON.stringify(
    SIGNATORY_ROLES.map((role, index) => ({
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

export function idem(route: string, body: unknown = {}): IdempotencyRequest {
  return {
    key: `test-${randomUUID()}`,
    route,
    requestHash: idempotencyRequestHash({ method: route.split(' ')[0]!, route, body }),
  };
}

export async function problemOf(
  call: Promise<unknown>,
): Promise<{ status: number; code: unknown }> {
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

export interface Student {
  readonly studentId: string;
  readonly programEnrollmentId: string;
}

/** Runs `work` as the migrator in one committed transaction (test-only). */
export async function asMigrator<T>(
  DB: ScratchDatabase,
  work: (client: Awaited<ReturnType<typeof connect>>) => Promise<T>,
): Promise<T> {
  const client = await connect(MIGRATOR_ROLE, DB);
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
 * Reads as the table owner past FORCE ROW LEVEL SECURITY, in a transaction
 * that is rolled back (test-only; the tables keep FORCE).
 */
export async function ownerRead<R extends Record<string, unknown>>(
  DB: ScratchDatabase,
  tables: readonly string[],
  text: string,
  values: unknown[],
): Promise<R[]> {
  const client = await connect(MIGRATOR_ROLE, DB);
  try {
    await client.query('BEGIN');
    for (const table of tables) {
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    const { rows } = await client.query<R>(text, values);
    return rows;
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}

/** Runs `work` as a NOLOGIN definer owner (test-only, DM-5). */
export function asDefinerOwner<T>(
  DB: ScratchDatabase,
  role: 'fn_sis_enrollment' | 'fn_sis_links',
  work: (client: Awaited<ReturnType<typeof connect>>) => Promise<T>,
): Promise<T> {
  return asMigrator(DB, async (client) => {
    // Test-only: acting as the definer owner, as the bootstrap runbook
    // does (DM-5); SET ROLE ends with the transaction's connection.
    await client.query(`SET ROLE ${role}`);
    return work(client);
  });
}

/** XT: an approved market with an online authorization of the program; returns its id. */
export async function seedAuthorization(DB: ScratchDatabase): Promise<string> {
  const authorization = randomUUID();
  const sync = await connect('app_refdata_sync', DB);
  try {
    await sync.query('BEGIN');
    await sync.query(
      `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
         VALUES ('XT', 'Example Country XT', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
    );
    await sync.query(
      `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
           residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
         VALUES ($1, 'XT', 1, 'approved', 'none', '2020-01-01', 'test_fixture', 'fixture',
                 $2::jsonb, $3::jsonb)`,
      [randomUUID(), review(), signoffs()],
    );
    await sync.query(
      `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
           delivery_mode, awarding_body, qualification_level, recognition_notes, valid_from,
           approved_by, approval_ref, signoffs)
         VALUES ($1, $2, 'XT', 'online', $3, 'ce', 'Example note', '2020-01-01T00:00:00Z',
                 'test_fixture', 'fixture', $4::jsonb)`,
      [authorization, PROGRAM_VERSION, AWARDING_BODY, signoffs()],
    );
    await sync.query(
      `INSERT INTO compliance.program_authorization_locations
           (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
      [authorization],
    );
    await sync.query('COMMIT');
  } catch (error) {
    await sync.query('ROLLBACK');
    throw error;
  } finally {
    await sync.end();
  }

  return authorization;
}

/** The academic structure of the specs: one session, its intake and two offerings. */
export interface TransferStructure {
  readonly intakeId: string;
  readonly sessionId: string;
  readonly offerings: Readonly<Record<'ex101' | 'ex102', string>>;
}

async function setDate(
  DB: ScratchDatabase,
  sessionId: string,
  by: string,
  kind: string,
  at: string,
) {
  await asMigrator(DB, (client) =>
    client.query(
      `INSERT INTO sis.session_dates (session_id, kind, at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (session_id, kind) DO UPDATE SET at = EXCLUDED.at`,
      [sessionId, kind, at, by],
    ),
  );
}

/** Sets up the structure as its owner (kind G), with open deadlines. */
export async function seedStructure(DB: ScratchDatabase, by: string): Promise<TransferStructure> {
  let sessionId = '';
  let intakeId = '';
  const offerings: Record<string, string> = {};
  await asMigrator(DB, async (client) => {
    const { rows: calendar } = await client.query<{ id: string }>(
      `INSERT INTO sis.academic_calendars (code, name, created_by, updated_by)
         VALUES ('EX-CAL-30', 'Example calendar (task 30)', $1, $1) RETURNING id::text`,
      [by],
    );
    const { rows: session } = await client.query<{ id: string }>(
      `INSERT INTO sis.academic_sessions (calendar_id, session_type, code, name, starts_on,
                                            ends_on, timezone, created_by, updated_by)
         VALUES ($1, 'term', 'T30-S1', 'Example term', current_date - 5, current_date + 90,
                 'UTC', $2, $2) RETURNING id::text`,
      [calendar[0]!.id, by],
    );
    sessionId = session[0]!.id;
    const { rows: intake } = await client.query<{ id: string }>(
      `INSERT INTO sis.intakes (program_version_id, session_id, application_deadline,
                                  created_by, updated_by)
         VALUES ($1, $2, $3, $4, $4) RETURNING id::text`,
      [PROGRAM_VERSION, sessionId, daysFromNow(-6), by],
    );
    intakeId = intake[0]!.id;
    for (const [name, version] of [
      ['ex101', EX101_V1],
      ['ex102', EX102_V1],
    ] as const) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO sis.course_offerings (course_version_id, session_id, delivery_mode,
                                             capacity, created_by, updated_by)
           VALUES ($1, $2, 'async', NULL, $3, $3) RETURNING id::text`,
        [version, sessionId, by],
      );
      offerings[name] = rows[0]!.id;
    }
  });
  await setDate(DB, sessionId, by, 'registration_open', daysFromNow(-10));
  await setDate(DB, sessionId, by, 'add_deadline', daysFromNow(10));
  await setDate(DB, sessionId, by, 'drop_deadline', daysFromNow(20));
  await setDate(DB, sessionId, by, 'census', daysFromNow(25));
  await setDate(DB, sessionId, by, 'last_withdrawal', daysFromNow(40));
  return { intakeId, sessionId, offerings: offerings as TransferStructure['offerings'] };
}
