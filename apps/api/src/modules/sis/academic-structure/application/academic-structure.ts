import type {
  AcademicCalendar,
  AcademicSession,
  CreateAcademicCalendarRequest,
  CreateAcademicSessionRequest,
  SessionDate,
  SessionDateKind,
  SetSessionDateRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  SESSION_DATES_LOCK_CLASS,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  SESSION_DATE_KINDS,
  StructureError,
  sessionDatesInOrder,
} from '../domain/structure-rules.js';
import {
  auditStructureWrite,
  iso,
  notFound,
  resourceIdOf,
  structureRead,
  structureWrite,
  type StructureCaller,
  type StructureWriteRequest,
} from './structure-access.js';

// The registrar's academic structure (Milestone 1 task 22; data model 2.7;
// CMS-SIS-03, CMS-ADM-01): calendars, typed and nested sessions with their
// key dates, intakes, course offerings and sections. HQ-owned (FMS-09,
// OPS-06): the routes check `sis.record.manage` on the HQ object, and the
// database guard lets only HQ staff write. Every change is one idempotent
// transaction in sis with its audit event; a curriculum reference is
// checked first, in its own transaction (D9). Rows are never deleted; a
// change that other rows may already rely on (a deadline, a capacity, a key
// date) names the row version it read.

/** A page request: rows after `afterId`, at most `limit` (one more is read for the cursor). */
export interface PageRequest {
  readonly limit: number;
  readonly afterId?: string;
}

/** A created or changed row and its idempotent outcome. */
export interface StructureOutcome<T> {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly value: T;
}

// ---------------------------------------------------------------------------
// Calendars
// ---------------------------------------------------------------------------

interface CalendarRow extends Record<string, unknown> {
  id: string;
  code: string;
  name: string;
  level: AcademicCalendar['level'];
  created_at_ms: number;
}

const CALENDAR_COLUMNS = sql`c.id::text, c.code, c.name, c.level,
  (extract(epoch FROM c.created_at) * 1000)::float8 AS created_at_ms`;

function toCalendar(row: CalendarRow): AcademicCalendar {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    level: row.level,
    createdAt: iso(row.created_at_ms),
  };
}

async function calendarRow(
  tx: ContextTransaction,
  id: string,
): Promise<AcademicCalendar | undefined> {
  const result = await tx.execute<CalendarRow>(
    sql`SELECT ${CALENDAR_COLUMNS} FROM sis.academic_calendars c WHERE c.id = ${id}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toCalendar(row);
}

/** Creates an academic calendar. */
export async function createCalendar(
  db: Database,
  request: StructureWriteRequest,
  body: CreateAcademicCalendarRequest,
): Promise<StructureOutcome<AcademicCalendar>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'sis.academic_calendar' },
    async (tx) => {
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO sis.academic_calendars (code, name, level)
            VALUES (${body.code}, ${body.name}, ${body.level ?? null})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditStructureWrite(tx, request, {
        action: 'sis.academic_calendar.created',
        targetType: 'sis.academic_calendar',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  const calendar = await structureRead(db, request.caller, (tx) =>
    calendarRow(tx, resourceIdOf(outcome)),
  );
  if (calendar === undefined) throw notFound();
  return { outcome, value: calendar };
}

/** One page of calendars, in id order. */
export function listCalendars(
  db: Database,
  caller: StructureCaller,
  page: PageRequest,
): Promise<AcademicCalendar[]> {
  return structureRead(db, caller, async (tx) => {
    const result = await tx.execute<CalendarRow>(
      sql`SELECT ${CALENDAR_COLUMNS} FROM sis.academic_calendars c
           WHERE (${page.afterId ?? null}::uuid IS NULL OR c.id > ${page.afterId ?? null}::uuid)
           ORDER BY c.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toCalendar);
  });
}

// ---------------------------------------------------------------------------
// Sessions and key dates
// ---------------------------------------------------------------------------

interface SessionRow extends Record<string, unknown> {
  id: string;
  calendar_id: string;
  parent_id: string | null;
  session_type: AcademicSession['sessionType'];
  code: string;
  name: string;
  starts_on: string;
  ends_on: string;
  timezone: string;
  created_at_ms: number;
}

interface DateRow extends Record<string, unknown> {
  session_id: string;
  kind: SessionDateKind;
  at_ms: number;
  row_version: number;
}

const SESSION_COLUMNS = sql`s.id::text, s.calendar_id::text, s.parent_id::text, s.session_type,
  s.code, s.name, s.starts_on::text, s.ends_on::text, s.timezone,
  (extract(epoch FROM s.created_at) * 1000)::float8 AS created_at_ms`;

function toDate(row: DateRow): SessionDate {
  return { kind: row.kind, at: iso(row.at_ms), rowVersion: row.row_version };
}

/** The key dates of sessions, by session id, in the fixed display order. */
async function datesOf(
  tx: ContextTransaction,
  sessionIds: readonly string[],
): Promise<Map<string, SessionDate[]>> {
  const byId = new Map<string, SessionDate[]>(sessionIds.map((id) => [id, []]));
  if (sessionIds.length === 0) return byId;
  const result = await tx.execute<DateRow>(
    sql`SELECT d.session_id::text, d.kind, (extract(epoch FROM d.at) * 1000)::float8 AS at_ms,
               d.row_version
          FROM sis.session_dates d
         WHERE d.session_id = ANY (${`{${sessionIds.join(',')}}`}::uuid[])`,
  );
  for (const row of result.rows) byId.get(row.session_id)?.push(toDate(row));
  for (const dates of byId.values()) {
    dates.sort((a, b) => SESSION_DATE_KINDS.indexOf(a.kind) - SESSION_DATE_KINDS.indexOf(b.kind));
  }
  return byId;
}

async function sessionsWithDates(
  tx: ContextTransaction,
  rows: readonly SessionRow[],
): Promise<AcademicSession[]> {
  const dates = await datesOf(
    tx,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: row.id,
    calendarId: row.calendar_id,
    parentId: row.parent_id,
    sessionType: row.session_type,
    code: row.code,
    name: row.name,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    timezone: row.timezone,
    dates: dates.get(row.id) ?? [],
    createdAt: iso(row.created_at_ms),
  }));
}

/** A session of the structure, or undefined (also read by offerings.ts). */
export async function sessionRow(
  tx: ContextTransaction,
  id: string,
): Promise<AcademicSession | undefined> {
  const result = await tx.execute<SessionRow>(
    sql`SELECT ${SESSION_COLUMNS} FROM sis.academic_sessions s WHERE s.id = ${id}::uuid`,
  );
  const [session] = await sessionsWithDates(tx, result.rows);
  return session;
}

/** Creates a session in a calendar (404 for an unknown calendar). */
export async function createSession(
  db: Database,
  request: StructureWriteRequest,
  calendarId: string,
  body: CreateAcademicSessionRequest,
): Promise<StructureOutcome<AcademicSession>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'sis.academic_session' },
    async (tx) => {
      if ((await calendarRow(tx, calendarId)) === undefined) throw notFound();
      const inserted = await tx.execute<{ id: string }>(
        sql`INSERT INTO sis.academic_sessions (calendar_id, parent_id, session_type, code, name,
                                               starts_on, ends_on, timezone)
            VALUES (${calendarId}::uuid, ${body.parentId ?? null}::uuid, ${body.sessionType},
                    ${body.code}, ${body.name}, ${body.startsOn}::date, ${body.endsOn}::date,
                    ${body.timezone})
            RETURNING id::text`,
      );
      const id = inserted.rows[0]!.id;
      await auditStructureWrite(tx, request, {
        action: 'sis.academic_session.created',
        targetType: 'sis.academic_session',
        targetId: id,
      });
      return { id, value: undefined };
    },
  );
  return { outcome, value: await readSession(db, request.caller, resourceIdOf(outcome)) };
}

/** One page of a calendar's sessions, in id order. */
export function listSessions(
  db: Database,
  caller: StructureCaller,
  calendarId: string,
  page: PageRequest,
): Promise<AcademicSession[]> {
  return structureRead(db, caller, async (tx) => {
    if ((await calendarRow(tx, calendarId)) === undefined) throw notFound();
    const result = await tx.execute<SessionRow>(
      sql`SELECT ${SESSION_COLUMNS} FROM sis.academic_sessions s
           WHERE s.calendar_id = ${calendarId}::uuid
             AND (${page.afterId ?? null}::uuid IS NULL OR s.id > ${page.afterId ?? null}::uuid)
           ORDER BY s.id LIMIT ${page.limit + 1}`,
    );
    return sessionsWithDates(tx, result.rows);
  });
}

/** One session with its key dates (404 when unknown). */
export async function readSession(
  db: Database,
  caller: StructureCaller,
  sessionId: string,
): Promise<AcademicSession> {
  const session = await structureRead(db, caller, (tx) => sessionRow(tx, sessionId));
  if (session === undefined) throw notFound();
  return session;
}

/**
 * Sets one key date of a session (CMS-SIS-03). The dates of one session
 * change one at a time (advisory key 14); the whole set must keep its
 * order after the change. Changing an existing date names its row version;
 * a missing or stale version answers 409, so a deadline nobody saw is never
 * overwritten.
 */
export async function setSessionDate(
  db: Database,
  request: StructureWriteRequest,
  sessionId: string,
  kind: SessionDateKind,
  body: SetSessionDateRequest,
): Promise<StructureOutcome<AcademicSession>> {
  const outcome = await structureWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'sis.academic_session' },
    async (tx) => {
      await tx.execute(
        sql`SELECT pg_catalog.pg_advisory_xact_lock(${SESSION_DATES_LOCK_CLASS}::int,
                                                    pg_catalog.hashtext(${sessionId}))`,
      );
      const exists = await tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM sis.academic_sessions s
                            WHERE s.id = ${sessionId}::uuid) AS found`,
      );
      if (exists.rows[0]?.found !== true) throw notFound();
      const current = (await datesOf(tx, [sessionId])).get(sessionId) ?? [];
      const existing = current.find((date) => date.kind === kind);
      if (existing !== undefined && existing.rowVersion !== body.rowVersion) {
        throw new StructureError('sis.version_conflict');
      }
      if (existing === undefined && body.rowVersion !== undefined) {
        throw new StructureError('sis.version_conflict');
      }
      const next = new Map(current.map((date) => [date.kind, new Date(date.at)] as const));
      next.set(kind, new Date(body.at));
      if (!sessionDatesInOrder(next)) throw new StructureError('sis.session_dates_out_of_order');
      if (existing === undefined) {
        await tx.execute(
          sql`INSERT INTO sis.session_dates (session_id, kind, at)
              VALUES (${sessionId}::uuid, ${kind}, ${body.at}::timestamptz)`,
        );
      } else {
        await tx.execute(
          sql`UPDATE sis.session_dates SET at = ${body.at}::timestamptz
               WHERE session_id = ${sessionId}::uuid AND kind = ${kind}`,
        );
      }
      await auditStructureWrite(tx, request, {
        action: 'sis.session_date.set',
        targetType: 'sis.academic_session',
        targetId: sessionId,
      });
      return { id: sessionId, value: undefined };
    },
  );
  return { outcome, value: await readSession(db, request.caller, sessionId) };
}

// Intakes, course offerings and sections live in their own files (size rule
// SIZE-1); they are exported from here too, so callers are unchanged.
export { createIntake, listIntakes, readIntake, updateIntake } from './intakes.js';
export {
  createOffering,
  createSection,
  listOfferings,
  listSections,
  updateOfferingCapacity,
  updateSectionCapacity,
} from './offerings.js';
