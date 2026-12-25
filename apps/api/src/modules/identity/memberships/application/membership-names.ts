import type { Membership } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { readPersonName } from '../../persons/application/persons.js';
import type { StaffCaller } from '../../staff-admin/application/staff-access.js';

// The staff list's display names (Milestone 2 task 4, the Milestone 1 task 3
// follow-up; SRS OPS-05, SEC-08; migration 20270128000000). A name is
// decrypted on the server only for a caller holding `core.membership.manage`
// through a current grant on the tenant itself (core.caller_reads_staff_names()),
// and only for a person with a current link to that tenant (the person_pii
// policy, read in the path tenant's scope alone). Each decrypt is metered on the caller's
// principal. Never an email; a name goes only into the answer, never into a
// log line or an audit event.

/**
 * `memberships` with their display names when the caller may read them,
 * otherwise as they are (`displayName: null`). Read in the path tenant's scope,
 * in one transaction.
 */
export async function withDisplayNames(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: StaffCaller,
  tenantId: string,
  memberships: readonly Membership[],
): Promise<Membership[]> {
  if (memberships.length === 0) return [...memberships];
  // Scoped to the path tenant only: the person_pii policy then shows only
  // persons with a current link to this tenant, never those reached through
  // the caller's other tenants (domain and security review of task 4).
  const context = { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
  return withTransactionContext(db, context, async (tx) => {
    const allowed = await tx.execute<{ allowed: boolean }>(
      sql`SELECT core.caller_reads_staff_names(${tenantId}::uuid) AS allowed`,
    );
    if (allowed.rows[0]?.allowed !== true) return [...memberships];
    const principal = { kind: 'person' as const, id: caller.personId };
    const named: Membership[] = [];
    for (const membership of memberships) {
      const name = await readPersonName(tx, keyStore, principal, membership.personId);
      const displayName = name === undefined ? '' : `${name.givenName} ${name.familyName}`.trim();
      named.push({ ...membership, displayName: displayName === '' ? null : displayName });
    }
    return named;
  });
}
