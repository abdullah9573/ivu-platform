import { NotFoundException } from '@nestjs/common';
import type { Application } from '@ivu/contracts';
import {
  getCorrelationId,
  writeAuditEvent,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';

// Applications and their documents (Milestone 1 task 24; SRS CMS-ADM-02,
// OPS-02, REG-01, REG-02; data model 2.6, 2.19.4; database design D3, D9,
// D14; milestone Decisions 17, 51; decision log 2026-12-23).
//
// The applicant has no tenant scope: every applicant transaction carries
// only their person id, and the database's self policies admit their own
// applications only, so anyone else's answers 404 (data model 4.3). The
// application is started from a published catalog entry; the server takes
// the intake, the program and (at submission) the handling franchise from
// it, never from the request, and runs the enrollment gate before the
// draft and again before the submission (REG-01, REG-02, HEF-01; no
// override). The draft lives only on the server (Decisions 17). Its
// answers are encrypted under the person's own data key (D14), so erasure
// crypto-shreds them; the database therefore cannot read them, and the
// rules on them (completeness, minimum age, country of residence in the
// entry's market) are checked here before the submission definer runs.
//
// Each read of another module runs in a transaction of its own (D9): the
// catalog entry through admissions' public reader, the intake through sis,
// the gate through compliance, the files through the files module, the
// person's key and email through core. The admissions write then runs in
// one transaction with the module's own idempotency key.
//
// This file holds the callers, their transaction contexts and the audit
// event; each use case has its own file next to it.

/** The signed-in applicant (the controller checked the applicant client). */
export interface ApplicantCaller {
  readonly personId: string;
}

/** What every applicant write needs from the request, all from the server side. */
export interface ApplicantWrite {
  readonly caller: ApplicantCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A write's outcome and the application as it now stands. */
export interface ApplicationOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly application: Application;
}

/** A staff member and their server-side scope (loadCallerAccess). */
export interface ApplicationStaffCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A clock, so tests never depend on the real date (tests rule). */
export type ApplicationClock = () => Date;

/** The real clock, the default of every use case that takes one. */
export const systemClock: ApplicationClock = () => new Date();

/** The applicant's transaction: no tenant scope, their own rows only (self policies). */
export function selfContext(caller: ApplicantCaller): TransactionContext {
  return { tenantIds: [], personId: caller.personId, scopeAll: false };
}

/**
 * A staff transaction: the path's tenant only (TEN-01), or, for HQ's
 * reassignment, the caller's whole scope (an HQ role that inherits down
 * reaches every franchise's applications).
 */
export function staffContext(
  caller: ApplicationStaffCaller,
  tenantId: string,
  wholeScope = false,
): TransactionContext {
  // The guard answered 404 outside the scope already; this keeps the rule.
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return {
    tenantIds: wholeScope ? caller.tenantIds : [tenantId],
    personId: caller.personId,
    scopeAll: false,
  };
}

/** Writes one audit event about an application, IDs and codes only (SEC-07). */
export async function auditApplication(
  tx: ContextTransaction,
  input: {
    readonly tenantId: string;
    readonly personId: string;
    readonly action: string;
    readonly applicationId: string;
    readonly route: string;
    readonly reasonCode?: string;
    /** The tenant the event is about (a reassignment names both, task 24 review). */
    readonly targetTenantId?: string;
  },
): Promise<void> {
  const correlationId = getCorrelationId();
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    occurredAt: new Date(),
    category: 'api_activity',
    action: input.action,
    outcome: 'success',
    severity: 'info',
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    actor: { type: 'person', id: input.personId },
    target: {
      type: 'admissions.application',
      id: input.applicationId,
      ...(input.targetTenantId === undefined ? {} : { tenantId: input.targetTenantId }),
    },
    route: input.route,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}
