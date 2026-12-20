import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ListRoleGrantsQuery, RequestRoleGrantRequest, RoleGrant } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextTransaction,
  type Database,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  iso,
  isoOrNull,
  refusalCode,
  refusalsMapped,
  resourceIdOf,
  staffContext,
  staffWrite,
  type StaffCaller,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';
import {
  approveRoleGrant,
  rejectRoleGrant,
  requestRoleGrant,
  revokeRoleGrant,
} from './role-grants.js';

// Role grants behind the staff routes (Milestone 1 task 3; database design
// D16; data model 4.4; FMS-09, TEN-05; threat model TOP-6, IDN-10). Every
// rule lives in the database: grantability and the tenant type in
// core.request_role_grant(), the approver rules, conflicts and two-person
// break-glass in the core.role_grants_guard() trigger, removability on
// revocation. The approval route also needs a fresh step-up sign-in (the
// sign-in guard, @RequireStepUp). The MFA enrolment and login-policy jobs
// start from the outbox events the grant trigger writes.

interface RoleGrantRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  membership_id: string;
  role_code: string;
  kind: RoleGrant['kind'];
  status: RoleGrant['status'];
  purpose: string | null;
  reason: string | null;
  valid_from_ms: number;
  valid_to_ms: number | null;
  requested_by: string;
  requested_at_ms: number;
  approved_by: string | null;
  approved_at_ms: number | null;
  second_approver_id: string | null;
  revoked_at_ms: number | null;
  revoke_reason: string | null;
}

const GRANT_COLUMNS = sql`g.id::text, g.tenant_id::text, g.membership_id::text, r.code AS role_code,
  g.kind, g.status, g.purpose, g.reason,
  (extract(epoch FROM g.valid_from) * 1000)::float8 AS valid_from_ms,
  (extract(epoch FROM g.valid_to) * 1000)::float8 AS valid_to_ms,
  g.requested_by::text, (extract(epoch FROM g.requested_at) * 1000)::float8 AS requested_at_ms,
  g.approved_by::text, (extract(epoch FROM g.approved_at) * 1000)::float8 AS approved_at_ms,
  g.second_approver_id::text, (extract(epoch FROM g.revoked_at) * 1000)::float8 AS revoked_at_ms,
  g.revoke_reason`;

function toRoleGrant(row: RoleGrantRow): RoleGrant {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    membershipId: row.membership_id,
    roleCode: row.role_code,
    kind: row.kind,
    status: row.status,
    purpose: row.purpose,
    reason: row.reason,
    validFrom: iso(row.valid_from_ms),
    validTo: isoOrNull(row.valid_to_ms),
    requestedBy: row.requested_by,
    requestedAt: iso(row.requested_at_ms),
    approvedBy: row.approved_by,
    approvedAt: isoOrNull(row.approved_at_ms),
    secondApproverId: row.second_approver_id,
    revokedAt: isoOrNull(row.revoked_at_ms),
    revokeReason: row.revoke_reason,
  };
}

async function readGrantRow(
  tx: ContextTransaction,
  tenantId: string,
  grantId: string,
): Promise<RoleGrant | undefined> {
  const result = await tx.execute<RoleGrantRow>(
    sql`SELECT ${GRANT_COLUMNS} FROM core.role_grants g JOIN core.roles r ON r.id = g.role_id
         WHERE g.tenant_id = ${tenantId}::uuid AND g.id = ${grantId}::uuid`,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRoleGrant(row);
}

async function reread(db: Database, caller: StaffCaller, tenantId: string, grantId: string) {
  const grant = await withTransactionContext(db, staffContext(caller), (tx) =>
    readGrantRow(tx, tenantId, grantId),
  );
  if (grant === undefined) throw new NotFoundException();
  return grant;
}

/** A created, changed or replayed grant. */
export interface RoleGrantOutcome {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly grant: RoleGrant;
}

/** Requests a grant on a membership of the tenant (core.request_role_grant). */
export async function requestTenantRoleGrant(
  db: Database,
  request: StaffWriteRequest,
  body: RequestRoleGrantRequest,
): Promise<RoleGrantOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'core.role_grant' },
    async (tx) => {
      // The membership must be this tenant's (the composite key would refuse
      // it anyway); another tenant's membership is not found here.
      const member = await tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM core.memberships m
                            WHERE m.tenant_id = ${request.tenantId}::uuid
                              AND m.id = ${body.membershipId}::uuid) AS found`,
      );
      if (member.rows[0]?.found !== true) throw new NotFoundException();
      const id = await requestRoleGrant(tx, {
        tenantId: request.tenantId,
        membershipId: body.membershipId,
        roleCode: body.roleCode,
        ...(body.kind === undefined ? {} : { kind: body.kind }),
        ...(body.purpose === undefined ? {} : { purpose: body.purpose }),
        ...(body.reason === undefined ? {} : { reason: body.reason }),
        ...(body.validFrom === undefined ? {} : { validFrom: new Date(body.validFrom) }),
        ...(body.validTo === undefined ? {} : { validTo: new Date(body.validTo) }),
      });
      return { id, value: undefined };
    },
  );
  return {
    outcome,
    grant: await reread(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** Which decision to take on a grant of the tenant. */
export type GrantDecision =
  | { readonly action: 'approve' }
  | { readonly action: 'reject' }
  | { readonly action: 'revoke'; readonly reasonCode: string };

/** Approves, rejects or revokes a grant of the tenant; the database checks who may. */
export async function decideTenantRoleGrant(
  db: Database,
  request: StaffWriteRequest,
  grantId: string,
  decision: GrantDecision,
): Promise<RoleGrantOutcome> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.role_grant' },
    async (tx) => {
      if ((await readGrantRow(tx, request.tenantId, grantId)) === undefined) {
        throw new NotFoundException();
      }
      const target = { tenantId: request.tenantId, grantId };
      switch (decision.action) {
        case 'approve':
          await approveRoleGrant(tx, target);
          break;
        case 'reject':
          await rejectRoleGrant(tx, target);
          break;
        case 'revoke':
          try {
            await revokeRoleGrant(tx, { ...target, reasonCode: decision.reasonCode });
          } catch (error) {
            // Revoking needs the right to grant or to remove the role: a
            // refusal here is target protection (R3-3, task 3 review D3).
            if (refusalCode(error) === 'core.grant_not_allowed') {
              throw new ForbiddenException({ code: 'identity.target_protected' });
            }
            throw error;
          }
          break;
      }
      return { id: grantId, value: undefined };
    },
  );
  return {
    outcome,
    grant: await reread(db, request.caller, request.tenantId, resourceIdOf(outcome)),
  };
}

/** One grant of the tenant, or 404. */
export function readTenantRoleGrant(
  db: Database,
  caller: StaffCaller,
  tenantId: string,
  grantId: string,
): Promise<RoleGrant> {
  return reread(db, caller, tenantId, grantId);
}

/** The grants of one tenant in id order (keyset pages, D19), optionally of one membership or status. */
export function listTenantRoleGrants(
  db: Database,
  caller: StaffCaller,
  tenantId: string,
  query: ListRoleGrantsQuery & { readonly afterId?: string },
): Promise<RoleGrant[]> {
  return refusalsMapped(() =>
    withTransactionContext(db, staffContext(caller), async (tx) => {
      const result = await tx.execute<RoleGrantRow>(
        sql`SELECT ${GRANT_COLUMNS} FROM core.role_grants g JOIN core.roles r ON r.id = g.role_id
             WHERE g.tenant_id = ${tenantId}::uuid
               ${query.status === undefined ? sql`` : sql`AND g.status = ${query.status}`}
               ${
                 query.membershipId === undefined
                   ? sql``
                   : sql`AND g.membership_id = ${query.membershipId}::uuid`
               }
               ${query.afterId === undefined ? sql`` : sql`AND g.id > ${query.afterId}::uuid`}
             ORDER BY g.id
             LIMIT ${query.limit + 1}`,
      );
      return result.rows.map(toRoleGrant);
    }),
  );
}
