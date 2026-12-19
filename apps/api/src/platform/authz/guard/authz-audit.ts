import { Logger } from '@nestjs/common';
import { writeAuditEvent } from '../../audit/writer/audit-writer.js';
import type { Principal } from '../../auth/principal.js';
import { getCorrelationId } from '../../context/correlation-context.js';
import type { Database } from '../../db/clients.js';
import { withTransactionContext } from '../../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import type { CheckObjectType } from '../model/authorization-model.js';

// Audit events of the policy guard (database design D3 rule 5, D12; threat
// model FGA-5, TOP-6; Milestone 0 task 13). Both go to the HQ stream: a
// person writes through the self policy (actor = the person in the
// context), a service through the scoped policy with only the HQ tenant in
// its context; the transaction does nothing else. Details hold the
// permission code and a reason code only (registered schemas, AUD-5).

/** Why a check was refused (the `reason` detail of `core.authz.denied`). */
export type DenialReason =
  | 'no_rule'
  | 'wrong_principal'
  | 'invalid_object'
  | 'not_permitted'
  | 'no_global_scope'
  | 'service_not_permitted';

/** One refused check. */
export interface DeniedCheck {
  readonly principal: Principal;
  /** The declared permission, or `none` for a route without a rule. */
  readonly permission: string;
  readonly reason: DenialReason;
  readonly object?: { readonly type: CheckObjectType; readonly id: string };
  /** The route template, never the URL with values. */
  readonly route?: string;
  readonly occurredAt: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where the policy guard records its decisions (AuthzAuditWriter in the app). */
export interface AuthzAuditSink {
  denied(check: DeniedCheck): Promise<void>;
  globalScopeUsed(input: GlobalScopeUse): Promise<void>;
}

/** One request that runs with all-tenant scope (D3). */
export interface GlobalScopeUse {
  readonly principal: Principal;
  readonly permission: string;
  readonly grantId: string;
  readonly route?: string;
  readonly occurredAt: Date;
}

/** Writes the guard's audit events on the app_api writer. */
export class AuthzAuditWriter implements AuthzAuditSink {
  private readonly logger = new Logger('Authz');

  constructor(private readonly db: Database) {}

  /**
   * Records a refused check. A failure to write is logged and swallowed:
   * the request is refused either way, and an audit outage must not turn a
   * denial into an error that hides it.
   */
  async denied(check: DeniedCheck): Promise<void> {
    try {
      await this.write(check.principal, (tx, actor) =>
        writeAuditEvent(tx, {
          tenantId: HQ_TENANT_ID,
          occurredAt: check.occurredAt,
          category: 'authorization',
          action: 'core.authz.denied',
          outcome: 'denied',
          reasonCode: check.reason,
          severity: 'low',
          actor,
          ...(check.object !== undefined && UUID.test(check.object.id)
            ? {
                target: {
                  type: check.object.type,
                  id: check.object.id,
                  ...(check.object.type === 'tenant' ? { tenantId: check.object.id } : {}),
                },
              }
            : {}),
          ...(check.route !== undefined ? { route: check.route } : {}),
          ...correlation(),
          details: {
            kind: 'plain',
            schemaVersion: 1,
            values: { permission: check.permission, reason: check.reason },
          },
        }),
      );
    } catch (error) {
      this.logger.error({ err: error, reason: check.reason }, 'Could not audit a denied check');
    }
  }

  /**
   * Records that a request runs with all-tenant scope (D3). Throws when the
   * event cannot be written: then the scope is not used (fail closed).
   */
  async globalScopeUsed(input: GlobalScopeUse): Promise<void> {
    await this.write(input.principal, (tx, actor) =>
      writeAuditEvent(tx, {
        tenantId: HQ_TENANT_ID,
        occurredAt: input.occurredAt,
        category: 'authorization',
        action: 'core.global_scope.used',
        outcome: 'success',
        severity: 'medium',
        actor: { ...actor, roleGrantId: input.grantId },
        actingScopeTenantId: HQ_TENANT_ID,
        ...(input.route !== undefined ? { route: input.route } : {}),
        ...correlation(),
        details: { kind: 'plain', schemaVersion: 1, values: { permission: input.permission } },
      }),
    );
  }

  private async write(
    principal: Principal,
    work: (
      tx: Parameters<Parameters<typeof withTransactionContext>[2]>[0],
      actor: { type: 'person' | 'service'; id: string; sessionId?: string },
    ) => Promise<void>,
  ): Promise<void> {
    if (principal.kind === 'person') {
      // The self policy: HQ stream, actor = app.person_id().
      await withTransactionContext(
        this.db,
        { tenantIds: [], personId: principal.personId, scopeAll: false },
        (tx) =>
          work(tx, {
            type: 'person',
            id: principal.personId,
            ...(principal.sessionId === '' ? {} : { sessionId: principal.sessionId }),
          }),
      );
    } else {
      await withTransactionContext(
        this.db,
        { tenantIds: [HQ_TENANT_ID], personId: null, scopeAll: false },
        (tx) => work(tx, { type: 'service', id: principal.servicePrincipalId }),
      );
    }
  }
}

function correlation(): { correlationId?: string } {
  const id = getCorrelationId();
  return id === undefined ? {} : { correlationId: id };
}
