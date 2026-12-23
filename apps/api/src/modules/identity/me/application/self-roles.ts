import { sql } from 'drizzle-orm';
import { withTransactionContext, type Database } from '../../../../platform/index.js';

// The self-scope roles of GET /v1/me (Milestone 1 task 37b (c); data model
// 4.4 and 4.3: "students and applicants act through self scope; the
// `student` and `applicant` roles have scope_level = self"). Self scope
// needs no membership and no role grant (memberships are staff only, D4):
// a self-scope role applies by rule, and its permission codes come from the
// role catalog (kind R), so the owner-approved catalog stays the one source
// of the codes.
//
// The rules:
// - `applicant`: the person signed in through a registration client (the
//   applicant client, `AUTH_REGISTRATION_CLIENT_IDS`). The client is the
//   verified token's `azp`, never request input. It is the same rule as the
//   applicant self routes (`franchise.self.apply`, `core.self.upload_file`:
//   applicant client only, milestone Decisions 13), so a newly signed-up
//   person can start an application before any application row exists.
// - `student`: while the person has a student record (sis.students,
//   Milestone 1 task 28), whatever client they signed in through: the
//   record is created only from an accepted application and never ends, so
//   a student keeps their self-scope codes under a suspended or closed
//   franchise (FMS-08, REG-06). The fact comes from the sis module's
//   check, read in the person's own self scope.
//
// Every route still checks its own rule; these codes only build menus.

/** A self-scope role of the catalog that GET /v1/me may report. */
export type SelfRole = 'applicant' | 'student';

/** The facts the self-scope rules read: all from the verified token or the server. */
export interface SelfRoleFacts {
  /** The client the person signed in through (`azp` of the verified token). */
  readonly clientId: string;
  /** The registration clients (config AUTH_REGISTRATION_CLIENT_IDS). */
  readonly applicantClientIds: readonly string[];
  /** Whether the person has a student record (server side). */
  readonly isStudent?: boolean;
}

/** The self-scope roles that apply to the caller now. */
export function selfRolesOf(facts: SelfRoleFacts): SelfRole[] {
  const roles: SelfRole[] = [];
  if (facts.applicantClientIds.includes(facts.clientId)) roles.push('applicant');
  if (facts.isStudent === true) roles.push('student');
  return roles;
}

/**
 * The permission codes of the given self-scope roles, from the role catalog:
 * only active roles whose scope level is `self`, so a catalog row of another
 * scope can never be reported as a self code. Sorted, without duplicates.
 */
export async function readSelfPermissions(
  db: Database,
  personId: string,
  roles: readonly SelfRole[],
): Promise<string[]> {
  if (roles.length === 0) return [];
  const rows = await withTransactionContext(
    db,
    { tenantIds: [], personId, scopeAll: false },
    async (tx) =>
      (
        await tx.execute<{ code: string }>(
          sql`SELECT DISTINCT rp.permission_code AS code
                FROM core.roles r
                JOIN core.role_permissions rp ON rp.role_id = r.id
               WHERE r.code = ANY (${sql.param([...roles])}::text[])
                 AND r.scope_level = 'self'
                 AND r.status = 'active'
               ORDER BY 1`,
        )
      ).rows,
  );
  return rows.map((row) => row.code);
}
