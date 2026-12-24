import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  DELIVERY_MODES,
  checkEnrollmentGate,
  type DeliveryMode,
  type EnrollmentGateCaller,
} from '../../../compliance/index.js';
import { linkStudentPersons } from '../../students/application/enrollment.js';
import { enrollmentGateRequest } from '../../students/domain/student-rules.js';

// Completing future-dated transfers on their day (Milestone 1 task 30;
// OPS-06 "with effective dates"; HEF-01; security review). For each due
// transfer the worker runs the enrollment gate again for the receiving
// franchise (a franchise suspended, ended or unfunded since the approval
// is refused and audited by the gate), then completes it in its own
// transaction through sis.complete_due_transfer(), which checks again that
// the program is active, no other transfer moved it, the sender still
// holds its link and the fresh authorization matches; the student's person
// links follow at once (the notice's email needs the receiving franchise's
// link). A refused transfer stays approved for HQ to reject and is checked
// again a day later (sis.note_transfer_refusal(): no audit flood); once a
// day overdue it raises an ops alert (an error log with a fixed code).

const logger = new Logger('Sis');

const WORKER_CONTEXT: TransactionContext = {
  tenantIds: [HQ_TENANT_ID],
  personId: null,
  scopeAll: false,
};
const WORKER_CALLER: EnrollmentGateCaller = {
  context: WORKER_CONTEXT,
  actor: { type: 'system', id: null },
};

/** Due transfers read per page. */
export const TRANSFER_COMPLETION_PAGE = 100;
const MAX_COMPLETION_PAGES = 20;
/** How long past its effective day a refused transfer waits before the ops alert. */
export const TRANSFER_OVERDUE_MS = 24 * 60 * 60 * 1000;

interface DueTransfer {
  readonly transfer_id: string;
  readonly student_id: string;
  readonly effective_at: string;
  readonly to_tenant_id: string;
  readonly program_version_id: string;
  readonly country_code: string;
  readonly delivery_mode: string;
}

/** What one run did. */
export interface TransferCompletionRun {
  readonly completed: number;
  readonly refused: number;
  readonly overdue: number;
}

function isDeliveryMode(value: string): value is DeliveryMode {
  return (DELIVERY_MODES as readonly string[]).includes(value);
}

async function duePage(db: Database, after: DueTransfer | undefined): Promise<DueTransfer[]> {
  return withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<DueTransfer>(
      sql`SELECT d.transfer_id::text, d.student_id::text, d.effective_at, d.to_tenant_id::text,
                 d.program_version_id::text, d.country_code, d.delivery_mode
            FROM sis.due_transfers(${after?.effective_at ?? null}::timestamptz,
                                   ${after?.transfer_id ?? null}::uuid,
                                   ${TRANSFER_COMPLETION_PAGE}::integer) d`,
    );
    return result.rows;
  });
}

/** Gate, then completion, for one due transfer; true when it completed. */
async function completeOne(db: Database, due: DueTransfer): Promise<boolean> {
  if (!isDeliveryMode(due.delivery_mode)) return false;
  const decision = await checkEnrollmentGate(
    db,
    WORKER_CALLER,
    enrollmentGateRequest({
      tenantId: due.to_tenant_id,
      programVersionId: due.program_version_id,
      countryCode: due.country_code,
      deliveryMode: due.delivery_mode,
    }),
  );
  if (!decision.allowed) {
    await withTransactionContext(db, WORKER_CONTEXT, (tx) =>
      tx.execute(sql`SELECT sis.note_transfer_refusal(${due.transfer_id}::uuid)`),
    );
    return false;
  }
  const refusal = await withTransactionContext(db, WORKER_CONTEXT, async (tx) => {
    const result = await tx.execute<{ refusal: string | null }>(
      sql`SELECT sis.complete_due_transfer(${due.transfer_id}::uuid,
                                           ${decision.programAuthorizationId}::uuid) AS refusal`,
    );
    return result.rows[0]?.refusal ?? null;
  });
  if (refusal !== null) return false;
  await linkStudentPersons(db, WORKER_CONTEXT, due.student_id);
  return true;
}

/**
 * Completes every due transfer it may, page by page past the refused ones
 * (a refused row never stalls the rest); one failure is logged by code and
 * tried again next run.
 */
export async function completeDueTransfers(
  db: Database,
  now: () => Date = () => new Date(),
): Promise<TransferCompletionRun> {
  const counts = { completed: 0, refused: 0, overdue: 0 };
  let after: DueTransfer | undefined;
  for (let page = 0; page < MAX_COMPLETION_PAGES; page += 1) {
    const rows = await duePage(db, after);
    for (const due of rows) {
      let done = false;
      try {
        done = await completeOne(db, due);
      } catch {
        logger.warn({ code: 'sis.transfer_completion_failed' }, 'Transfer completion deferred');
      }
      if (done) {
        counts.completed += 1;
      } else {
        counts.refused += 1;
        if (now().getTime() - Date.parse(due.effective_at) > TRANSFER_OVERDUE_MS) {
          counts.overdue += 1;
        }
      }
    }
    after = rows.at(-1);
    if (rows.length < TRANSFER_COMPLETION_PAGE) break;
  }
  if (counts.overdue > 0) {
    logger.error(
      { code: 'sis.transfer_completion_overdue', count: counts.overdue },
      'Approved transfers past their effective day cannot complete',
    );
  }
  return counts;
}
