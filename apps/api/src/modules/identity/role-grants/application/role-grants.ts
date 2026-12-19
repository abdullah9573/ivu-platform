import { sql } from 'drizzle-orm';
import { type AuthenticationLevel, type ContextTransaction } from '../../../../platform/index.js';

// Role grants (database design D16; data model 2.19.8, 4.4; FMS-09, TEN-05;
// threat model TOP-6; Milestone 0 task 12). Every rule is enforced in the
// database: grantability and the tenant type in core.request_role_grant(),
// the approver rules, write-once fields and separation of duties in the
// core.role_grants_guard() trigger. The follow-up identity jobs (MFA
// enrolment after an approval that raised the grantee's needed sign-in
// level, the login-policy sync after a revocation) are not queued here: the
// worker starts them from the `core.role_grant.approved` and
// `core.role_grant.revoked` outbox events written in the same transaction,
// so a job is never lost between the commit and the enqueue (task 14,
// decision log 2026-12-19 R2-S3).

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
