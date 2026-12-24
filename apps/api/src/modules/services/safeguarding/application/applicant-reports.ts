import { NotFoundException } from '@nestjs/common';
import type { SafeguardingReportReceipt } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type AlertSink,
  type Database,
  type IdempotencyRequest,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import type { ReportInput, ReportRow } from './own-reports.js';
import { reportConcern } from './report-concern.js';
import {
  correlation,
  iso,
  reporterIndex,
  selfContext,
  type SafeguardingOutcomeOf,
} from './safeguarding-access.js';
import { mapped } from './safeguarding-errors.js';

// A signed-in applicant's or student's own safeguarding report (Milestone 1
// tasks 45 and 45b, owner decision 2026-12-24; for students Milestone 2
// task 2, migration 20270102000200). The database decides the tenant: a
// student's current franchise, otherwise the applicant's handling
// franchise (task 45b rule).

/**
 * The tenant a signed-in student or applicant reports to, read by the
 * database in self scope, never a client value: a student's current
 * franchise (Milestone 2 task 2); otherwise the handling franchise of the
 * applicant's latest live application or, without one, of their latest
 * application closed within 90 days (task 45b). 404 without one.
 */
async function applicantTenant(db: Database, personId: string): Promise<string> {
  const tenantId = await mapped(() =>
    withTransactionContext(db, selfContext(personId), async (tx) => {
      const result = await tx.execute<{ tenant_id: string | null }>(
        sql`SELECT services.my_report_tenant_v3()::text AS tenant_id`,
      );
      return result.rows[0]?.tenant_id ?? null;
    }),
  );
  if (tenantId === null) throw new NotFoundException();
  return tenantId;
}

/** A student's or applicant's report: to the student's current franchise, else the application's. */
export async function reportConcernAsApplicant(
  db: Database,
  keyStore: PersonalDataKeyStore,
  alert: AlertSink,
  write: { readonly personId: string; readonly idempotency: IdempotencyRequest },
  input: ReportInput,
): Promise<SafeguardingOutcomeOf<SafeguardingReportReceipt>> {
  // A retry keeps the tenant of its first try (final domain review).
  const keyTenant = await mapped(() =>
    withTransactionContext(
      db,
      selfContext(write.personId),
      async (tx) =>
        (
          await tx.execute<{ tenant_id: string | null }>(
            sql`SELECT services.my_report_key_tenant(${write.idempotency.key})::text AS tenant_id`,
          )
        ).rows[0]?.tenant_id ?? null,
    ),
  );
  const tenantId = keyTenant ?? (await applicantTenant(db, write.personId));
  return reportConcern(
    db,
    keyStore,
    alert,
    { caller: { personId: write.personId, tenantIds: [tenantId] }, idempotency: write.idempotency },
    tenantId,
    input,
    (ticketId) => readOwnReportAsApplicant(db, keyStore, write.personId, ticketId),
  );
}

/** A student's or applicant's own report: its status only, matched by their reporter HMAC on any tenant. */
export async function readOwnReportAsApplicant(
  db: Database,
  keyStore: PersonalDataKeyStore,
  personId: string,
  reportId: string,
): Promise<SafeguardingReportReceipt> {
  // By the reporter's HMAC only, whatever has happened to the applications
  // since (final domain review).
  const index = await reporterIndex(keyStore, personId);
  return mapped(() =>
    withTransactionContext(db, selfContext(personId), async (tx) => {
      const result = await tx.execute<ReportRow & { tenant_id_out: string }>(
        sql`SELECT tenant_id_out::text AS tenant_id_out, ticket_id_out::text AS ticket_id_out,
                   priority_out, status_out, created_at_out
              FROM services.my_own_report_v2(${reportId}::uuid, ${index.hmac}::bytea,
                                          ${correlation()}::uuid)`,
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFoundException();
      return {
        id: row.ticket_id_out,
        tenantId: row.tenant_id_out,
        priority: row.priority_out,
        status: row.status_out,
        createdAt: iso(row.created_at_out),
      };
    }),
  );
}
