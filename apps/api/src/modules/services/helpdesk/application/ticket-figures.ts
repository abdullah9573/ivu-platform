import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { helpdeskProblem } from './helpdesk-errors.js';

// The franchise dashboard's ticket counts (Milestone 1 task 34; SRS OPS-01
// "support tickets and service metrics", OPS-09). No login role reads the
// tickets: services.franchise_ticket_counts() (owner fn_services_helpdesk,
// migration 20261228400100) checks the caller's scope and
// `franchise.dashboard.read` again and counts only the franchise's open,
// non-sensitive support tickets, never a safeguarding or sensitive case, a
// complaint or an appeal. Reads only `services`: its own transaction (D9).

/** The franchise's open support tickets and those past a time limit. */
export interface TicketFigures {
  readonly open: number;
  readonly pastTimeLimit: number;
}

/** The ticket counts of one franchise, in the caller's scope. */
export async function readTicketFigures(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<TicketFigures> {
  try {
    return await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ open_count: number; past_limit_count: number }>(
        sql`SELECT c.open_count::integer AS open_count,
                   c.past_limit_count::integer AS past_limit_count
              FROM services.franchise_ticket_counts(${tenantId}::uuid) c`,
      );
      const row = result.rows[0];
      return { open: row?.open_count ?? 0, pastTimeLimit: row?.past_limit_count ?? 0 };
    });
  } catch (error) {
    throw helpdeskProblem(error);
  }
}
