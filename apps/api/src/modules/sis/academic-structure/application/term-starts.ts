import type pg from 'pg';

// The term starts other modules react to (Milestone 1 task 21; milestone
// Decisions 44; D9): the franchise module's teach-out funding re-check opens
// one re-check per franchise when a term starts. A term is an academic
// session of type `term` or `semester`. Global HQ data with no personal data
// (kind G), read by the worker on its own pool, one statement (its own
// transaction).

/** A term and its first day (a civil date, YYYY-MM-DD). */
export interface TermStart {
  readonly sessionId: string;
  readonly startsOn: string;
}

/** Terms that start between two civil dates, both included (at most 1000). */
export async function listTermStarts(
  pool: Pick<pg.Pool, 'query'>,
  from: string,
  to: string,
): Promise<TermStart[]> {
  const result = await pool.query<{ session_id: string; starts_on: string }>(
    `SELECT s.id::text AS session_id, s.starts_on::text AS starts_on FROM sis.academic_sessions s
      WHERE s.session_type IN ('term', 'semester') AND s.starts_on BETWEEN $1::date AND $2::date
      ORDER BY s.starts_on, s.id
      LIMIT 1000`,
    [from, to],
  );
  return result.rows.map((row) => ({ sessionId: row.session_id, startsOn: row.starts_on }));
}
