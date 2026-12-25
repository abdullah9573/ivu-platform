import type { Membership } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { readPersonName } from '../../persons/application/persons.js';
import { staffContext, type StaffCaller } from '../../staff-admin/application/staff-access.js';

// The staff list's display names (Milestone 2 task 4, the Milestone 1 task 3
// follow-up; SRS OPS-05, SEC-08; migration 20270128000000). A name is
// decrypted on the server only for a caller who is current staff of the
// tenant and holds `core.membership.manage` on it
// (core.caller_reads_staff_names()), and only for a person the tenant may
// see (the person_pii policy: the caller's own record or a person linked to
// one of the caller's tenants). Each decrypt is metered on the caller's
// principal. Never an email; a name goes only into the answer, never into a
// log line or an audit event.

/**
 * `memberships` with their display names when the caller may read them,
 * otherwise as they are (`displayName: null`). Read in the caller's scope,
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
  return withTransactionContext(db, staffContext(caller), async (tx) => {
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
