import { NotFoundException } from '@nestjs/common';
import type {
  CreateInvitationRequest,
  CreatedInvitation,
  Invitation,
  ListMembershipsQuery,
  Membership,
  SetupLinkRequest,
} from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type PersonalDataKeyStore,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  refusalsMapped,
  resourceIdOf,
  staffContext,
  staffWrite,
  type StaffCaller,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';
import { withDisplayNames } from './membership-names.js';
import { endMembership, inviteMember, revokeInvitation } from './memberships.js';

// Invitations and memberships behind the staff routes (Milestone 1 task 3;
// data model 2.19.3; threat model IDN-12, TEN-04, API-2). Writes go through
// the definer functions (core.invite_member, core.revoke_invitation,
// core.end_membership), which check `core.membership.manage` and target
// protection in the database; reads run under row-level security in the
// caller's scope, and the route's tenant must be in that scope (404
// otherwise, data model 4.3).

interface InvitationRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  kind: Invitation['kind'];
  title: string | null;
  status: Invitation['status'];
  expires_at_ms: number;
  created_at_ms: number;
}

interface MembershipRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  person_id: string;
  kind: Membership['kind'];
  title: string | null;
  origin: Membership['origin'];
  status: Membership['status'];
  valid_from_ms: number;
  valid_to_ms: number | null;
  ended_reason: string | null;
}

const MEMBERSHIP_COLUMNS = sql`m.id::text, m.tenant_id::text, m.person_id::text, m.kind, m.title,
  m.origin, m.status, (extract(epoch FROM m.valid_from) * 1000)::float8 AS valid_from_ms,
  (extract(epoch FROM m.valid_to) * 1000)::float8 AS valid_to_ms, m.ended_reason`;

function toMembership(row: MembershipRow): Membership {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    personId: row.person_id,
    kind: row.kind,
    title: row.title,
    origin: row.origin,
    status: row.status,
    validFrom: iso(row.valid_from_ms),
    validTo: isoOrNull(row.valid_to_ms),
    endedReason: row.ended_reason,
    // Names only on the reads, for a caller allowed them (membership-names.ts).
    displayName: null,
  };
}

/** A membership of the tenant, read in the caller's scope (RLS). */
export async function readMembershipRow(
  tx: ContextTransaction,
  tenantId: string,
  membershipId: string,
): Promise<Membership | undefined> {
  const result = await tx.execute<MembershipRow>(
    sql`SELECT ${MEMBERSHIP_COLUMNS} FROM core.memberships m
         WHERE m.tenant_id = ${tenantId}::uuid AND m.id = ${membershipId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toMembership(row);
}

async function readInvitationRow(
  tx: ContextTransaction,
  tenantId: string,
  invitationId: string,
): Promise<Invitation | undefined> {
  const result = await tx.execute<InvitationRow>(
    sql`SELECT i.id::text, i.tenant_id::text, i.kind, i.title,
               -- An unused invitation past its end is expired for the reader too.
               CASE WHEN i.status = 'pending' AND i.expires_at <= now() THEN 'expired'
                    ELSE i.status END AS status,
               (extract(epoch FROM i.expires_at) * 1000)::float8 AS expires_at_ms,
               (extract(epoch FROM i.created_at) * 1000)::float8 AS created_at_ms
          FROM core.invitations i
         WHERE i.tenant_id = ${tenantId}::uuid AND i.id = ${invitationId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id,
        tenantId: row.tenant_id,
        kind: row.kind,
        title: row.title,
        status: row.status,
        expiresAt: iso(row.expires_at_ms),
        createdAt: iso(row.created_at_ms),
      };
}

/** Reads a resource just written, in the caller's scope on the writer (read-your-write, D21). */
async function reread<T>(
  db: Database,
  caller: StaffCaller,
  read: (tx: ContextTransaction) => Promise<T | undefined>,
): Promise<T> {
  const found = await withTransactionContext(db, staffContext(caller), read);
  if (found === undefined) throw new NotFoundException();
  return found;
}

/** A created or replayed invitation. */
export interface InvitationOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly invitation: CreatedInvitation;
}

/**
 * Invites someone to the tenant (core.invite_member). The one-time token is
 * returned only by the first run; a replay answers `token: null`, since
 * only the token's hash is stored (IDN-12).
 */
export async function createInvitation(
  db: Database,
  keyStore: PersonalDataKeyStore,
  request: StaffWriteRequest,
  body: CreateInvitationRequest,
): Promise<InvitationOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'core.invitation' },
    async (tx) => {
      const created = await inviteMember(tx, keyStore, {
        tenantId: request.tenantId,
        kind: body.kind,
        email: body.email,
        ...(body.title === undefined ? {} : { title: body.title }),
      });
      return { id: created.invitationId, value: created.token };
    },
  );
  const invitation = await reread(db, request.caller, (tx) =>
    readInvitationRow(tx, request.tenantId, resourceIdOf(outcome)),
  );
  return {
    outcome,
    invitation: { ...invitation, token: outcome.replayed ? null : outcome.value },
  };
}

/** Revokes a pending invitation of the tenant (core.revoke_invitation). */
export async function revokeTenantInvitation(
  db: Database,
  request: StaffWriteRequest,
  invitationId: string,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly invitation: Invitation }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.invitation' },
    async (tx) => {
      // Another tenant's invitation is not found here, even inside the scope.
      if ((await readInvitationRow(tx, request.tenantId, invitationId)) === undefined) {
        throw new NotFoundException();
      }
      await revokeInvitation(tx, { tenantId: request.tenantId, invitationId });
      return { id: invitationId, value: undefined };
    },
  );
  const invitation = await reread(db, request.caller, (tx) =>
    readInvitationRow(tx, request.tenantId, resourceIdOf(outcome)),
  );
  return { outcome, invitation };
}

/** Ends a membership of the tenant now (core.end_membership, target protection). */
export async function endTenantMembership(
  db: Database,
  request: StaffWriteRequest,
  membershipId: string,
  reasonCode: string,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly membership: Membership }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.membership' },
    async (tx) => {
      if ((await readMembershipRow(tx, request.tenantId, membershipId)) === undefined) {
        throw new NotFoundException();
      }
      await endMembership(tx, { tenantId: request.tenantId, membershipId, reasonCode });
      return { id: membershipId, value: undefined };
    },
  );
  const membership = await reread(db, request.caller, (tx) =>
    readMembershipRow(tx, request.tenantId, resourceIdOf(outcome)),
  );
  return { outcome, membership };
}

/** One membership of the tenant with its display name when the caller may read it, or 404. */
export async function readMembership(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: StaffCaller,
  tenantId: string,
  membershipId: string,
): Promise<Membership> {
  const membership = await reread(db, caller, (tx) =>
    readMembershipRow(tx, tenantId, membershipId),
  );
  const [named] = await withDisplayNames(db, keyStore, caller, tenantId, [membership]);
  return named!;
}

/**
 * The memberships of one tenant in id order (keyset pages, D19): at most
 * `limit` rows after `afterId`, plus one to tell whether a next page
 * exists. Only this tenant's rows, never its subtree's; display names when
 * the caller may read them (Milestone 2 task 4).
 */
export async function listMemberships(
  db: Database,
  keyStore: PersonalDataKeyStore,
  caller: StaffCaller,
  tenantId: string,
  query: ListMembershipsQuery & { readonly afterId?: string },
): Promise<Membership[]> {
  const rows = await refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), async (tx) => {
      const result = await tx.execute<MembershipRow>(
        sql`SELECT ${MEMBERSHIP_COLUMNS} FROM core.memberships m
             WHERE m.tenant_id = ${tenantId}::uuid
               ${query.status === undefined ? sql`` : sql`AND m.status = ${query.status}`}
               ${query.afterId === undefined ? sql`` : sql`AND m.id > ${query.afterId}::uuid`}
             ORDER BY m.id
             LIMIT ${query.limit + 1}`,
      );
      return result.rows.map(toMembership);
    }),
  );
  return withDisplayNames(db, keyStore, caller, tenantId, rows);
}

/**
 * Asks the worker to send the account setup link again
 * (core.request_staff_setup_link, task 3 review D4): only for a live
 * administrator-created membership; the job sends a link only while the
 * person's Keycloak user has no password.
 */
export async function requestSetupLink(
  db: Database,
  request: StaffWriteRequest,
  membershipId: string,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly setupLink: SetupLinkRequest }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.membership' },
    async (tx) => {
      if ((await readMembershipRow(tx, request.tenantId, membershipId)) === undefined) {
        throw new NotFoundException();
      }
      await tx.execute(
        sql`SELECT core.request_staff_setup_link(${request.tenantId}::uuid,
                                                 ${membershipId}::uuid)`,
      );
      return { id: membershipId, value: undefined };
    },
  );
  const membership = await reread(db, request.caller, (tx) =>
    readMembershipRow(tx, request.tenantId, resourceIdOf(outcome)),
  );
  return { outcome, setupLink: { membershipId: membership.id, personId: membership.personId } };
}
