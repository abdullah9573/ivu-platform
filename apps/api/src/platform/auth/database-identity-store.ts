import { sql } from 'drizzle-orm';
import type { Database } from '../db/clients.js';
import type {
  AccountStatus,
  IdentityRef,
  IdentityStore,
  PersonAccount,
  ServiceAccount,
  ServiceRef,
  SessionRef,
} from './identity-store.js';
import { AUTHENTICATION_LEVELS, type AuthenticationLevel } from './principal.js';

// The database IdentityStore (03-data-model 4.2; threat model IDN-4, TOP-5;
// decision log 2026-12-17; Milestone 0 task 12). Every call is one query to
// a SECURITY DEFINER function owned by fn_core_identity: the guard runs
// before any person context exists, and the functions return only this
// caller's own facts. Nothing is cached: account status, the session
// denylist and the per-account cut-off are read on every request. It uses
// the writer pool, never a replica, so a revocation is seen at once (D21).

const ACCOUNT_STATUSES: readonly AccountStatus[] = ['active', 'locked', 'closed'];
const SERVICE_STATUSES: readonly ServiceAccount['status'][] = ['active', 'disabled'];

/** Thrown when the database answers with a value the port does not know (fail closed). */
export class IdentityStoreError extends Error {
  override readonly name = 'IdentityStoreError';
}

interface AccountRow extends Record<string, unknown> {
  account_id: string;
  account_person_id: string;
  account_status: string;
  required_level: string;
}

/** IdentityStore over `core.find_account()` and its sibling functions. */
export class DatabaseIdentityStore implements IdentityStore {
  /** @param db The `app_api` writer (createDatabaseClients). */
  constructor(private readonly db: Database) {}

  async findPersonAccount(ref: IdentityRef): Promise<PersonAccount | undefined> {
    const result = await this.db.execute<AccountRow>(
      sql`SELECT account_id::text, account_person_id::text, account_status, required_level
            FROM core.find_account(${ref.issuer}, ${ref.subject})`,
    );
    const row = result.rows[0];
    if (row === undefined) return undefined;
    if (!ACCOUNT_STATUSES.includes(row.account_status as AccountStatus)) {
      throw new IdentityStoreError('unknown account status');
    }
    if (!AUTHENTICATION_LEVELS.includes(row.required_level as AuthenticationLevel)) {
      throw new IdentityStoreError('unknown authentication level');
    }
    return {
      accountId: row.account_id,
      personId: row.account_person_id,
      status: row.account_status as AccountStatus,
      requiredAuthenticationLevel: row.required_level as AuthenticationLevel,
    };
  }

  async isSessionRevoked(ref: SessionRef): Promise<boolean> {
    const issuedAt = Number.isFinite(ref.issuedAt.getTime()) ? ref.issuedAt.toISOString() : null;
    const startedAt =
      ref.authenticatedAt !== undefined && Number.isFinite(ref.authenticatedAt.getTime())
        ? ref.authenticatedAt.toISOString()
        : null;
    // The cut-off counts from the last sign-in, `auth_time` (task 3 review B1).
    const result = await this.db.execute<{ revoked: boolean }>(
      sql`SELECT core.is_session_revoked_at(${ref.issuer}, ${ref.subject},
                                            ${ref.sessionId === '' ? null : ref.sessionId},
                                            ${issuedAt}::timestamptz,
                                            ${startedAt}::timestamptz) AS revoked`,
    );
    // Anything but an explicit false counts as revoked (fail closed).
    return result.rows[0]?.revoked !== false;
  }

  async isSessionDenylisted(ref: {
    readonly issuer: string;
    readonly sessionId: string;
  }): Promise<boolean> {
    const result = await this.db.execute<{ denied: boolean }>(
      sql`SELECT core.is_session_denylisted(${ref.issuer},
                                            ${ref.sessionId === '' ? null : ref.sessionId}) AS denied`,
    );
    // Anything but an explicit false counts as ended (fail closed).
    return result.rows[0]?.denied !== false;
  }

  async findServicePrincipal(ref: ServiceRef): Promise<ServiceAccount | undefined> {
    const result = await this.db.execute<{ principal_id: string; principal_status: string }>(
      sql`SELECT principal_id::text, principal_status
            FROM core.find_service_principal(${ref.issuer}, ${ref.clientId})`,
    );
    const row = result.rows[0];
    if (row === undefined) return undefined;
    if (!SERVICE_STATUSES.includes(row.principal_status as ServiceAccount['status'])) {
      throw new IdentityStoreError('unknown service status');
    }
    return {
      servicePrincipalId: row.principal_id,
      status: row.principal_status as ServiceAccount['status'],
    };
  }
}
