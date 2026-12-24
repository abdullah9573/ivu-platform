import { NotFoundException } from '@nestjs/common';
import type {
  SafeguardingCaseStatus,
  SafeguardingPriority,
  SafeguardingReportReceipt,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  correlation,
  iso,
  reporterIndex,
  tenantContext,
  type SafeguardingCaller,
} from './safeguarding-access.js';
import { mapped } from './safeguarding-errors.js';

// The reporter's read of their own report: its status only (Milestone 1
// task 45; OPS-09).

/** What a report holds once validated by its contract. */
export interface ReportInput {
  readonly priority: SafeguardingPriority;
  readonly description: string;
  readonly subjectPersonId?: string;
}

/** One report receipt row of a definer. */
export interface ReportRow extends Record<string, unknown> {
  ticket_id_out: string;
  priority_out: SafeguardingPriority;
  status_out: SafeguardingCaseStatus;
  created_at_out: Date | string;
}

/** The reporter's own report on the tenant, matched by their reporter HMAC, or 404. */
export async function ownReport(
  tx: ContextTransaction,
  tenantId: string,
  reportId: string,
  index: Buffer,
): Promise<SafeguardingReportReceipt> {
  const result = await tx.execute<ReportRow>(
    sql`SELECT ticket_id_out::text AS ticket_id_out, priority_out, status_out, created_at_out
          FROM services.own_safeguarding_report(${tenantId}::uuid, ${reportId}::uuid,
                                                ${index}::bytea, ${correlation()}::uuid)`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return {
    id: row.ticket_id_out,
    tenantId,
    priority: row.priority_out,
    status: row.status_out,
    createdAt: iso(row.created_at_out),
  };
}

/** The reporter's own report: its status only. Anyone else's is not found. */
export async function readOwnReport(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: SafeguardingCaller,
  tenantId: string,
  reportId: string,
): Promise<SafeguardingReportReceipt> {
  const context = tenantContext(caller, tenantId);
  const index = await reporterIndex(keyStore, caller.personId);
  return mapped(() =>
    withTransactionContext(db, context, (tx) => ownReport(tx, tenantId, reportId, index.hmac)),
  );
}
