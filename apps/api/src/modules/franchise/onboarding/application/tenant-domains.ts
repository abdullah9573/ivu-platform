import { randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { AddTenantDomainRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
} from '../../../../platform/index.js';
import type { DomainVerifier } from '../domain/domain-verifier.js';
import { txtProvesControl, verificationRecordName } from '../domain/onboarding-rules.js';
import {
  assertTenantStatus,
  auditStep,
  hqContext,
  isUuid,
  mapped,
  type OnboardingWrite,
} from './onboarding-common.js';
import { onboardingStep, written, type OnboardingOutcome } from './onboarding-view.js';

// The franchise's authorized domains (Milestone 1 task 21; FMS-07).

/** Statuses in which domains are added, verified or revoked. */
const DOMAIN_STATUSES = ['contracted', 'onboarding', 'active', 'suspended'] as const;

/**
 * Adds a domain, pending until its TXT record proves control. The token is
 * 32 random bytes, base64url; it is public once published in DNS.
 */
export async function addTenantDomain(
  db: Database,
  write: OnboardingWrite,
  body: AddTenantDomainRequest,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertTenantStatus(db, context, tenantId, DOMAIN_STATUSES);
  return onboardingStep(
    db,
    write,
    context,
    async (tx) => {
      const token = randomBytes(32).toString('base64url');
      const result = await tx.execute<{ id: string }>(
        sql`INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, added_by)
            VALUES (${tenantId}::uuid, ${body.domain}, ${token}, ${caller.personId}::uuid)
            RETURNING id::text`,
      );
      const id = result.rows[0]!.id;
      await auditStep(tx, {
        tenantId,
        personId: caller.personId,
        action: 'franchise.tenant_domain.added',
        targetType: 'franchise.tenant_domain',
        targetId: id,
        route: write.idempotency.route,
      });
      return written('franchise.tenant_domain', id, 201);
    },
    // Another franchise (or this one) already holds the domain.
    'franchise.domain_taken',
  );
}

async function lockDomain(
  tx: ContextTransaction,
  tenantId: string,
  domainId: string,
): Promise<{ domain: string; token: string; status: string }> {
  if (!isUuid(domainId)) throw new NotFoundException();
  const result = await tx.execute<{ domain: string; verification_token: string; status: string }>(
    sql`SELECT d.domain, d.verification_token, d.status FROM franchise.tenant_domains d
         WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid
           FOR UPDATE`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundException();
  return { domain: row.domain, token: row.verification_token, status: row.status };
}

/** Marks a locked domain verified or revoked by the caller, with its audit event. */
async function settleDomain(
  tx: ContextTransaction,
  write: OnboardingWrite,
  domainId: string,
  status: 'verified' | 'revoked',
) {
  const { caller, tenantId } = write;
  await tx.execute(
    status === 'verified'
      ? sql`UPDATE franchise.tenant_domains d
               SET status = 'verified', verified_by = ${caller.personId}::uuid,
                   verified_at = pg_catalog.now(), row_version = d.row_version + 1,
                   updated_at = pg_catalog.now()
             WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`
      : sql`UPDATE franchise.tenant_domains d
               SET status = 'revoked', revoked_by = ${caller.personId}::uuid,
                   revoked_at = pg_catalog.now(), row_version = d.row_version + 1,
                   updated_at = pg_catalog.now()
             WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`,
  );
  await auditStep(tx, {
    tenantId,
    personId: caller.personId,
    action: `franchise.tenant_domain.${status}`,
    targetType: 'franchise.tenant_domain',
    targetId: domainId,
    route: write.idempotency.route,
    admin: true,
  });
  return written('franchise.tenant_domain', domainId);
}

/**
 * Verifies a pending domain: its `_ivu-verification` TXT record must carry
 * the token. The DNS lookup runs before the transaction (no outside call
 * inside the idempotent work); a replay returns the stored answer.
 */
export async function verifyTenantDomain(
  db: Database,
  verifier: DomainVerifier,
  write: OnboardingWrite,
  domainId: string,
): Promise<OnboardingOutcome> {
  const { caller, tenantId } = write;
  const context = hqContext(caller, tenantId);
  await assertTenantStatus(db, context, tenantId, DOMAIN_STATUSES);
  const current = await withTransactionContext(db, context, async (tx) => {
    if (!isUuid(domainId)) throw new NotFoundException();
    const result = await tx.execute<{ domain: string; verification_token: string }>(
      sql`SELECT d.domain, d.verification_token FROM franchise.tenant_domains d
           WHERE d.tenant_id = ${tenantId}::uuid AND d.id = ${domainId}::uuid`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new NotFoundException();
    return row;
  });
  const records = await mapped(() => verifier.txtRecords(verificationRecordName(current.domain)));
  const proven = txtProvesControl(records, current.verification_token);
  return onboardingStep(db, write, context, async (tx) => {
    const domain = await lockDomain(tx, tenantId, domainId);
    if (domain.status !== 'pending') {
      throw new ConflictException({ code: 'franchise.domain_transition_invalid' });
    }
    if (!proven) {
      throw new ConflictException({ code: 'franchise.domain_not_proven' });
    }
    return settleDomain(tx, write, domainId, 'verified');
  });
}

/** Revokes a pending or verified domain; it frees the name for another franchise. */
export async function revokeTenantDomain(
  db: Database,
  write: OnboardingWrite,
  domainId: string,
): Promise<OnboardingOutcome> {
  const context = hqContext(write.caller, write.tenantId);
  return onboardingStep(db, write, context, async (tx) => {
    const domain = await lockDomain(tx, write.tenantId, domainId);
    if (domain.status === 'revoked') {
      throw new ConflictException({ code: 'franchise.domain_transition_invalid' });
    }
    return settleDomain(tx, write, domainId, 'revoked');
  });
}
