import type { Onboarding } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  executeIdempotent,
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
  type TransactionContext,
} from '../../../../platform/index.js';
import {
  countryBlocker,
  franchiseBlockers,
  hqContext,
  mapped,
  tenantStatusOf,
  type OnboardingCaller,
  type OnboardingWrite,
} from './onboarding-common.js';
import {
  readDomains,
  readFundingChecks,
  readOpenRechecks,
  readPlans,
  readTasks,
} from './onboarding-rows.js';

// Franchise onboarding (Milestone 1 task 21; FMS-07, REG-06, HEF-12;
// milestone Decisions 18, 30, 37 and 44; decision log 2026-12-22).
//
// HQ staff (the route checks `franchise.lifecycle.activate`, or
// `franchise.funding.check` for HQ finance checking funding evidence, owner
// decision 2026-12-23) act in their own tenant scope on app_api: it holds
// HQ and, by the franchise_director or hq_finance_approver role's
// inheritance, every franchise below it. The database decides what may
// change (migrations 20261223100200, 20261223100300 and 20261223200100):
// only callers whose scope holds HQ write, checklist entries are
// append-only, a domain is verified or revoked once, a teach-out plan's
// content never changes and its preparer never approves it, a funding check
// is decided once by HQ finance, never its submitter, and its outcome
// follows from the amounts. Each step is
// one transaction with its idempotency key and audit event, so a failed
// step leaves nothing behind (FMS-07 "failed onboarding rolls back
// provisioning"); checks that read other modules run first, each in its own
// transaction (D9).
//
// This file holds the onboarding view and the shared step; the checklist,
// domains, teach-out plans and funding checks each have their own file.

/** A write's outcome and the onboarding as it now stands. */
export interface OnboardingOutcome {
  readonly outcome: IdempotentOutcome<string>;
  readonly onboarding: Onboarding;
}

/** Statuses in which teach-out plans and funding are worked on (re-checks and renewal after go-live). */
export const TEACH_OUT_STATUSES = ['contracted', 'onboarding', 'active', 'suspended'] as const;

/** The idempotent result of a step that wrote `id`. */
export function written(resourceType: string, id: string, statusCode = 200) {
  return { result: { statusCode, resourceType, resourceId: id }, value: id };
}

/**
 * The franchise's onboarding as it stands: the checklist (missing items
 * open), the domains, the plans with their funding checks, whether the
 * teach-out is funded, the open re-checks and what activation still needs
 * (with the caller as the requester).
 */
export async function readOnboarding(
  db: Database,
  caller: OnboardingCaller,
  tenantId: string,
): Promise<Onboarding> {
  const context = hqContext(caller, tenantId);
  const tenantStatus = await tenantStatusOf(db, context, tenantId);
  const view = await withTransactionContext(db, context, async (tx) => {
    const fundingChecks = await readFundingChecks(tx, tenantId);
    const funded = await tx.execute<{ funded: boolean }>(
      sql`SELECT franchise.teach_out_funded(${tenantId}::uuid) AS funded`,
    );
    return {
      tasks: await readTasks(tx, tenantId),
      domains: await readDomains(tx, tenantId),
      teachOutPlans: await readPlans(tx, tenantId, fundingChecks),
      funded: funded.rows[0]?.funded === true,
      openRechecks: (await readOpenRechecks(tx, tenantId)).filter(
        (recheck) => recheck.answeredBy === null,
      ),
    };
  });
  const country = await countryBlocker(db, context, tenantId);
  const blockers = await franchiseBlockers(db, context, tenantId, 'active', caller.personId, null);
  return {
    tenantId,
    tenantStatus,
    ...view,
    activationBlockers: country === null ? blockers : [country, ...blockers],
  };
}

/**
 * One onboarding step in its idempotent transaction on the franchise's
 * keys, then the onboarding as it now stands. `uniqueCode` names the
 * conflict a unique index raises for this step.
 */
export async function onboardingStep(
  db: Database,
  write: OnboardingWrite,
  context: TransactionContext,
  work: (tx: ContextTransaction) => Promise<ReturnType<typeof written>>,
  uniqueCode?: string,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const outcome = await mapped(
    () =>
      executeIdempotent(
        db,
        context,
        { ...write.idempotency, tenantId, principalId: caller.personId },
        work,
        { keySchema: 'franchise' },
      ),
    uniqueCode,
  );
  return { outcome, onboarding: await readOnboarding(db, write.caller, write.tenantId) };
}
