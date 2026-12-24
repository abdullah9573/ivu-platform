import { NotFoundException } from '@nestjs/common';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  type ContextTransaction,
  type Database,
  type DecryptPrincipal,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type PersonalDataKeyStore,
  type TransactionContext,
} from '../../../../platform/index.js';
import { reporterIndexValue } from '../domain/case-envelopes.js';
import { mapped } from './safeguarding-errors.js';

export { correlation, iso, isoOrNull } from '../../shared/application/services-common.js';

// The safeguarding report route (Milestone 1 task 45, go-live gate (b);
// SRS OPS-09, REG-04, CMS-SVC-02; database design D9, D14, D15; migration
// 20261224300500; decision log 2026-12-24).
//
// Every read and write is one call to a definer of fn_services_safeguarding,
// the separate sensitive role, which checks the caller's permission and
// assignment again and writes the audit event in the same transaction. These
// files only build the envelopes and decrypt them: the report text, each
// note and the reporter's id are encrypted under the case's own data key
// before they reach the database, and decrypted only for the assigned
// officer. The services module keeps its own idempotency keys (D9).
//
// This file holds the callers, their contexts and the shared helpers; the
// reporter, officer, lead and alert paths each have their own file.

/** The caller as the policy guard established it. */
export interface SafeguardingCaller {
  readonly personId: string;
  readonly tenantIds: readonly string[];
}

/** A state-changing request: the caller and the interceptor's idempotency request. */
export interface SafeguardingWrite {
  readonly caller: SafeguardingCaller;
  readonly idempotency: IdempotencyRequest;
}

/** A step taken or replayed, with its answer. */
export interface SafeguardingOutcomeOf<B> {
  readonly outcome: IdempotentOutcome<unknown>;
  readonly body: B;
}

/** A page request of the two case lists. */
export interface CasePageRequest {
  readonly limit: number;
  readonly beforeId?: string;
}

/** The transaction context on one tenant of the caller's scope (404 otherwise). */
export function tenantContext(caller: SafeguardingCaller, tenantId: string): TransactionContext {
  if (!caller.tenantIds.includes(tenantId)) throw new NotFoundException();
  return { tenantIds: [tenantId], personId: caller.personId, scopeAll: false };
}

/** The HQ context of the officer and lead routes. */
export function hqContext(caller: SafeguardingCaller): TransactionContext {
  return tenantContext(caller, HQ_TENANT_ID);
}

/** The self context of a signed-in applicant: no tenant scope. */
export function selfContext(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

/** The key store principal of the caller (decryption is metered per person). */
export function principalOf(caller: SafeguardingCaller): DecryptPrincipal {
  return { kind: 'person', id: caller.personId };
}

/** The caller's reporter HMAC (purpose `safeguarding_reporter`). */
export async function reporterIndex(keyStore: PersonalDataKeyStore, personId: string) {
  return keyStore.blindIndex('safeguarding_reporter', reporterIndexValue(personId));
}

/**
 * One HQ write through a definer, idempotent on the services module's own
 * keys (D9): `work` returns the id of what it wrote.
 */
export function hqStep(
  db: Database,
  context: TransactionContext,
  write: SafeguardingWrite,
  answer: { readonly statusCode: 200 | 201; readonly resourceType: string },
  work: (tx: ContextTransaction) => Promise<string>,
): Promise<IdempotentOutcome<string>> {
  return mapped(() =>
    executeIdempotent(
      db,
      context,
      { ...write.idempotency, tenantId: HQ_TENANT_ID, principalId: write.caller.personId },
      async (tx) => {
        const id = await work(tx);
        return {
          result: {
            statusCode: answer.statusCode,
            resourceType: answer.resourceType,
            resourceId: id,
          },
          value: id,
        };
      },
      { keySchema: 'services' },
    ),
  );
}
