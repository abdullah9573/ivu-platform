import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { OffboardingRequest, SignOut } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import type {
  ContextTransaction,
  Database,
  IdempotentOutcome,
} from '../../../../platform/index.js';
import {
  refusalCode,
  resourceIdOf,
  staffWrite,
  type StaffWriteRequest,
} from '../../staff-admin/application/staff-access.js';
import { requestOffboarding } from './offboarding.js';

// Offboarding and sign-out routes (Milestone 1 task 3; OPS-05; data model
// 4.2; threat model IDN-4, TOP-5). The person must work for the route's
// tenant as the caller sees it (404 otherwise, data model 4.3); the
// database then checks the caller's permission on EVERY tenant the person
// works for and target protection:
//
// - offboarding: core.request_offboarding() writes the request row, its
//   audit event and the outbox event; the worker runs it as this caller
//   (ends memberships, locks the accounts, moves the token cut-off, disables
//   the Keycloak user and ends its sessions);
// - sign-out: core.revoke_account_tokens() moves the token cut-off now, so
//   the very next request with an older token is refused; the account
//   trigger writes `core.account.tokens_revoked`, from which the worker ends
//   the Keycloak sessions, so no refresh token mints a new token.

async function personWorksHere(
  tx: ContextTransaction,
  tenantId: string,
  personId: string,
): Promise<void> {
  const result = await tx.execute<{ found: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM core.memberships m
                        WHERE m.tenant_id = ${tenantId}::uuid
                          AND m.person_id = ${personId}::uuid
                          AND m.status <> 'ended') AS found`,
  );
  if (result.rows[0]?.found !== true) throw new NotFoundException();
}

/** Asks for the person's offboarding as the caller (core.request_offboarding). */
export async function requestPersonOffboarding(
  db: Database,
  request: StaffWriteRequest,
  personId: string,
  reasonCode: string,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly request: OffboardingRequest }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 201, resourceType: 'core.offboarding_request' },
    async (tx) => {
      await personWorksHere(tx, request.tenantId, personId);
      const id = await requestOffboarding(tx, { personId, reasonCode });
      return { id, value: undefined };
    },
  );
  return { outcome, request: { id: resourceIdOf(outcome), personId } };
}

/** Signs the person out everywhere (core.revoke_account_tokens). */
export async function signPersonOut(
  db: Database,
  request: StaffWriteRequest,
  personId: string,
): Promise<{ readonly outcome: IdempotentOutcome<unknown>; readonly signOut: SignOut }> {
  const outcome = await staffWrite(
    db,
    request,
    { statusCode: 200, resourceType: 'core.person' },
    async (tx) => {
      await personWorksHere(tx, request.tenantId, personId);
      try {
        await tx.execute(sql`SELECT core.revoke_account_tokens(${personId}::uuid)`);
      } catch (error) {
        // The route already checked `core.session.revoke` on this tenant and
        // that the person works here, so a refusal now means the person holds
        // a role the caller may not remove, or works where the caller may
        // not sign them out: target protection (R2-S2, review R2-DN5).
        if (refusalCode(error) === 'core.permission_denied') {
          throw new ForbiddenException({ code: 'identity.target_protected' });
        }
        throw error;
      }
      return { id: personId, value: undefined };
    },
  );
  return { outcome, signOut: { personId: resourceIdOf(outcome) } };
}
