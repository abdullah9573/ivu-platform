import type { SessionDateKind } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { SESSION_DATE_KINDS } from '../domain/structure-rules.js';

// What other modules learn about intakes and sessions (Milestone 1 task 22;
// D9): admissions reads them through these functions, each in a transaction
// of its own, never by querying sis. The structure is global HQ data with no
// personal data (kind G), so any caller context may read it.

/** The facts of an intake the catalog shows and checks. */
export interface IntakeFacts {
  readonly intakeId: string;
  readonly programVersionId: string;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly applicationDeadline: Date;
}

interface FactsRow extends Record<string, unknown> {
  intake_id: string;
  program_version_id: string;
  session_id: string;
  session_name: string;
  starts_on: string;
  ends_on: string;
  deadline_ms: number;
}

const FACT_COLUMNS = sql`i.id::text AS intake_id, i.program_version_id::text,
  i.session_id::text, s.name AS session_name, s.starts_on::text, s.ends_on::text,
  (extract(epoch FROM i.application_deadline) * 1000)::float8 AS deadline_ms`;

function toFacts(row: FactsRow): IntakeFacts {
  return {
    intakeId: row.intake_id,
    programVersionId: row.program_version_id,
    sessionId: row.session_id,
    sessionName: row.session_name,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    applicationDeadline: new Date(row.deadline_ms),
  };
}

/** The facts of the named intakes, by id; unknown ids are absent. */
export function readIntakeFacts(
  db: Database,
  context: TransactionContext,
  intakeIds: readonly string[],
): Promise<Map<string, IntakeFacts>> {
  return withTransactionContext(db, context, async (tx) => {
    const facts = new Map<string, IntakeFacts>();
    if (intakeIds.length === 0) return facts;
    const result = await tx.execute<FactsRow>(
      sql`SELECT ${FACT_COLUMNS}
            FROM sis.intakes i JOIN sis.academic_sessions s ON s.id = i.session_id
           WHERE i.id = ANY (${`{${intakeIds.join(',')}}`}::uuid[])`,
    );
    for (const row of result.rows) facts.set(row.intake_id, toFacts(row));
    return facts;
  });
}

/**
 * One page of the intakes still open for applications at `now` (deadline
 * after it), in id order: what a tenant may market.
 */
export function listOpenIntakes(
  db: Database,
  context: TransactionContext,
  page: { readonly now: Date; readonly limit: number; readonly afterId?: string },
): Promise<IntakeFacts[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<FactsRow>(
      sql`SELECT ${FACT_COLUMNS}
            FROM sis.intakes i JOIN sis.academic_sessions s ON s.id = i.session_id
           WHERE i.application_deadline > ${page.now.toISOString()}::timestamptz
             AND (${page.afterId ?? null}::uuid IS NULL OR i.id > ${page.afterId ?? null}::uuid)
           ORDER BY i.id LIMIT ${page.limit + 1}`,
    );
    return result.rows.map(toFacts);
  });
}

/** The key dates of a session in time order (CMS-SIS-03), for the catalog's deadlines. */
export function readSessionDates(
  db: Database,
  context: TransactionContext,
  sessionId: string,
): Promise<{ readonly kind: SessionDateKind; readonly at: Date }[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ kind: SessionDateKind; at_ms: number }>(
      sql`SELECT d.kind, (extract(epoch FROM d.at) * 1000)::float8 AS at_ms
            FROM sis.session_dates d WHERE d.session_id = ${sessionId}::uuid`,
    );
    return result.rows
      .map((row) => ({ kind: row.kind, at: new Date(row.at_ms) }))
      .sort(
        (a, b) =>
          a.at.getTime() - b.at.getTime() ||
          SESSION_DATE_KINDS.indexOf(a.kind) - SESSION_DATE_KINDS.indexOf(b.kind),
      );
  });
}
