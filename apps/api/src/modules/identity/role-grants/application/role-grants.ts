import { sql } from 'drizzle-orm';
import {
  type AuthenticationLevel,
  type ContextTransaction,
  type IdentityJobScheduler,
} from '../../../../platform/index.js';

// Role grants (database design D16; data model 2.19.8, 4.4; FMS-09, TEN-05;
// threat model TOP-6; Milestone 0 task 12). Every rule is enforced in the
// database: grantability and the tenant type in core.request_role_grant(),
// the approver rules, write-once fields and separation of duties in the
// core.role_grants_guard() trigger. This service only adds the follow-up
// jobs: when a grant raises the grantee's needed sign-in level, the MFA
// enrolment job; when a revocation lowers it, the login-policy sync.

const LEVEL_ORDER: readonly AuthenticationLevel[] = ['password', 'mfa', 'phishing_resistant'];

/** A grant request. */
export interface RequestRoleGrantInput {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly roleCode: string;
  readonly scopeObject?: { readonly type: string; readonly id: string };
  readonly kind?: 'standard' | 'delegation' | 'break_glass';
  readonly purpose?: string;
  readonly reason?: string;
  readonly validFrom?: Date;
  readonly validTo?: Date;
}

/** Requests a grant (core.request_role_grant); returns its id. */
export async function requestRoleGrant(
  tx: ContextTransaction,
  input: RequestRoleGrantInput,
): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`SELECT core.request_role_grant(
              ${input.tenantId}::uuid, ${input.membershipId}::uuid, ${input.roleCode},
              ${input.scopeObject?.type ?? null}, ${input.scopeObject?.id ?? null}::uuid,
              ${input.kind ?? 'standard'}, ${input.purpose ?? null}, ${input.reason ?? null},
              ${input.validFrom?.toISOString() ?? null}::timestamptz,
              ${input.validTo?.toISOString() ?? null}::timestamptz)::text AS id`,
  );
  return result.rows[0]!.id;
}

/** The grantee and their needed sign-in level before and after a change. */
export interface GrantLevelChange {
  readonly personId: string;
  readonly levelBefore: AuthenticationLevel;
  readonly levelAfter: AuthenticationLevel;
}

async function levelChange(
  tx: ContextTransaction,
  query: ReturnType<typeof sql>,
): Promise<GrantLevelChange> {
  const result = await tx.execute<{
    grantee_person_id: string;
    level_before: AuthenticationLevel;
    level_after: AuthenticationLevel;
  }>(query);
  const row = result.rows[0]!;
  return {
    personId: row.grantee_person_id,
    levelBefore: row.level_before,
    levelAfter: row.level_after,
  };
}

/** Approves a grant (core.approve_role_grant). */
export function approveRoleGrant(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly grantId: string },
): Promise<GrantLevelChange> {
  return levelChange(
    tx,
    sql`SELECT grantee_person_id::text, level_before, level_after
          FROM core.approve_role_grant(${input.tenantId}::uuid, ${input.grantId}::uuid)`,
  );
}

/** Revokes an approved grant (core.revoke_role_grant). */
export function revokeRoleGrant(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly grantId: string; readonly reasonCode: string },
): Promise<GrantLevelChange> {
  return levelChange(
    tx,
    sql`SELECT grantee_person_id::text, level_before, level_after
          FROM core.revoke_role_grant(${input.tenantId}::uuid, ${input.grantId}::uuid,
                                      ${input.reasonCode})`,
  );
}

/** Rejects or withdraws a requested grant (core.reject_role_grant). */
export async function rejectRoleGrant(
  tx: ContextTransaction,
  input: { readonly tenantId: string; readonly grantId: string },
): Promise<void> {
  await tx.execute(
    sql`SELECT core.reject_role_grant(${input.tenantId}::uuid, ${input.grantId}::uuid)`,
  );
}

/**
 * Queues the identity job a committed grant change needs: the MFA
 * enrolment job when the needed level rose (the first MFA-role grant, or a
 * first HQ privileged role), the login-policy sync when it fell. Call it
 * only after the transaction that made the change has committed.
 */
export async function scheduleFollowUp(
  scheduler: IdentityJobScheduler,
  change: GrantLevelChange,
  grant: { readonly tenantId: string; readonly grantId: string },
): Promise<'mfa_enrolment' | 'login_policy_sync' | 'none'> {
  const before = LEVEL_ORDER.indexOf(change.levelBefore);
  const after = LEVEL_ORDER.indexOf(change.levelAfter);
  // Jobs carry the grant's ids only; the worker re-reads the grant (S2, D3).
  if (after > before) {
    await scheduler.scheduleMfaEnrolment(grant);
    return 'mfa_enrolment';
  }
  if (after < before) {
    await scheduler.scheduleLoginPolicySync(grant);
    return 'login_policy_sync';
  }
  return 'none';
}
