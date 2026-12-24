import { ConflictException } from '@nestjs/common';
import type { OffboardingStepResult } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type TransactionContext,
} from '../../../../platform/index.js';
import { disableOffboardedAccounts, offboardingOpenPayments } from '../../../finance/index.js';
import { revokeOffboardedDomains } from '../../../franchise/index.js';
import {
  auditOffboarding,
  hqContext,
  mapped,
  offboardingWrite,
  storedOrRefused,
  type OffboardingOutcome,
  type OffboardingWrite,
} from './offboarding-access.js';
import {
  insertEvidence,
  openRow,
  readOffboarding,
  type EvidenceInput,
} from './offboarding-checklist.js';

// The stamped steps of the checklist: identities, domains and integrations
// here, local copies in local-copies.ts (Milestone 1 task 52; TEN-09).

/** A step that is stamped once by its actor. */
export type StampedStep = 'identities' | 'domains' | 'integrations' | 'local_copies';

const STAMP_COLUMNS: Readonly<Record<StampedStep, readonly [string, string]>> = {
  identities: ['identities_checked_by', 'identities_checked_at'],
  domains: ['domains_revoked_by', 'domains_revoked_at'],
  integrations: ['integrations_disabled_by', 'integrations_disabled_at'],
  local_copies: ['local_copies_deleted_by', 'local_copies_deleted_at'],
};

/** What a step's work did: how many things changed and the evidence to record. */
export interface StepWork {
  readonly changed: number;
  readonly evidence: readonly EvidenceInput[];
}

/**
 * Runs a step's work (in the modules' own transactions), then records its
 * evidence and stamps it with its audit event. A stamped step answers its
 * stored result for the same key and is refused without it.
 */
export async function stampStep(
  db: Database,
  write: OffboardingWrite,
  step: StampedStep,
  doWork: (context: TransactionContext) => Promise<StepWork>,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  const context = hqContext(write.caller, write.tenantId);
  const row = await openRow(db, context, write.tenantId);
  const [byColumn, atColumn] = STAMP_COLUMNS[step];
  if (row[byColumn] !== null) {
    const outcome = await storedOrRefused(db, write, 200, 'core.offboarding_step_done');
    return {
      outcome,
      body: { offboarding: await readOffboarding(db, write.caller, write.tenantId), changed: 0 },
    };
  }
  if (row.status !== 'open') throw new ConflictException({ code: 'core.offboarding_submitted' });
  const done = await mapped(() => doWork(context));
  const outcome = await offboardingWrite(db, write, 200, async (tx) => {
    await insertEvidence(tx, write, row.id, step, done.evidence);
    await tx.execute(
      sql`UPDATE core.tenant_offboardings o
             SET ${sql.identifier(byColumn)} = ${write.caller.personId}::uuid,
                 ${sql.identifier(atColumn)} = pg_catalog.now(),
                 row_version = o.row_version + 1, updated_at = pg_catalog.now()
           WHERE o.tenant_id = ${write.tenantId}::uuid AND o.id = ${row.id}::uuid`,
    );
    await auditOffboarding(tx, write, {
      action: `core.offboarding.${step}_done`,
      targetId: row.id,
    });
    return row.id;
  });
  return {
    outcome,
    body: {
      offboarding: await readOffboarding(db, write.caller, write.tenantId),
      changed: done.changed,
    },
  };
}

/** The exited franchise and its centres (core.offboarding_tenants()). */
async function offboardingTenants(
  db: Database,
  context: TransactionContext,
  tenantId: string,
): Promise<string[]> {
  return withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<{ tenants: string[] }>(
      sql`SELECT core.offboarding_tenants(${tenantId}::uuid)::text[] AS tenants`,
    );
    return result.rows[0]?.tenants ?? [];
  });
}

/**
 * Verifies that the exit left no live membership, grant or invitation of
 * the franchise and its centres (TEN-09 "revoke identities"); the guard
 * refuses the stamp otherwise.
 */
export function checkOffboardingIdentities(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'identities', async (context) => {
    const live = await withTransactionContext(db, context, async (tx) => {
      const result = await tx.execute<{ n: string }>(
        sql`SELECT core.offboarding_live_access(${write.tenantId}::uuid)::text AS n`,
      );
      return Number(result.rows[0]?.n ?? '0');
    });
    if (live !== 0) throw new ConflictException({ code: 'core.offboarding_access_left' });
    return {
      changed: 0,
      evidence: [{ category: 'staff_access', disposition: 'verified', itemCount: 0 }],
    };
  });
}

/** Revokes every domain of the franchise and its centres (TEN-09 "revoke ... domains"). */
export function revokeOffboardingDomains(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'domains', async (context) => {
    const tenants = await offboardingTenants(db, context, write.tenantId);
    const revoked = await revokeOffboardedDomains(db, context, tenants);
    return {
      changed: revoked,
      evidence: [{ category: 'tenant_domains', disposition: 'revoked', itemCount: revoked }],
    };
  });
}

/**
 * Disables every payment provider account of the franchise and its centres
 * (TEN-09 "revoke keys, integrations"): webhooks and checkouts of a
 * disabled account stop working.
 */
export function disableOffboardingIntegrations(
  db: Database,
  write: OffboardingWrite,
): Promise<OffboardingOutcome<OffboardingStepResult>> {
  return stampStep(db, write, 'integrations', async (context) => {
    // A payment, checkout or refund still in progress would land on a
    // disabled account and be lost (money is exact); the definer refuses
    // too, in the same transaction as the disabling.
    if ((await offboardingOpenPayments(db, context, write.tenantId)) !== 0) {
      throw new ConflictException({ code: 'core.offboarding_payments_open' });
    }
    const disabled = await disableOffboardedAccounts(db, context, write.tenantId);
    return {
      changed: disabled,
      evidence: [
        { category: 'payment_provider_accounts', disposition: 'disabled', itemCount: disabled },
      ],
    };
  });
}
