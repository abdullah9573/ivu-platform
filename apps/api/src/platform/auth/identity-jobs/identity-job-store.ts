import { sql } from 'drizzle-orm';
import type { Database } from '../../db/clients.js';
import { withTransactionContext } from '../../db/context/transaction-context.js';
import { AUTHENTICATION_LEVELS, type AuthenticationLevel } from '../principal.js';

// Database side of the identity jobs (Milestone 0 task 12). The jobs run in
// the worker as `app_worker` and carry IDs only (threat model OBX-6; review
// S2, D3). No tenant scope is taken from the job: the grant jobs act on what
// the grant row says now (core.grant_job_target, core.revoke_grantee_tokens),
// and offboarding runs as the administrator who asked, whose grants the
// database checks now (core.offboard_person with core.has_permission). An
// administrator who lost the permission before the job ran is refused.

/** What a grant job needs about the grantee. */
export interface GrantJobTarget {
  readonly personId: string;
  /** The grant is approved, unrevoked and unexpired on an active membership. */
  readonly grantCurrent: boolean;
  /** The grantee's needed sign-in level now, from all their grants. */
  readonly requiredLevel: AuthenticationLevel;
  readonly identities: readonly {
    readonly issuer: string;
    readonly subject: string;
    readonly status: string;
  }[];
}

/** A Keycloak identity returned by offboarding. */
export interface ProviderIdentity {
  readonly issuer: string;
  readonly subject: string;
}

/** Thrown when the database returns a level the code does not know (fail closed). */
export class IdentityJobStoreError extends Error {
  override readonly name = 'IdentityJobStoreError';
}

const NO_CONTEXT = { tenantIds: [], personId: null, scopeAll: false } as const;

/** Database calls of the identity jobs, each in its own transaction. */
export class IdentityJobStore {
  /** @param db The `app_worker` writer. */
  constructor(private readonly db: Database) {}

  /** The grantee and their identities, or undefined for an unknown grant. */
  async grantTarget(tenantId: string, grantId: string): Promise<GrantJobTarget | undefined> {
    const rows = await withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{
        grantee_person_id: string;
        grant_current: boolean;
        target_issuer: string | null;
        target_subject: string | null;
        target_status: string | null;
        target_level: string;
      }>(
        sql`SELECT grantee_person_id::text, grant_current, target_issuer, target_subject,
                   target_status, target_level
              FROM core.grant_job_target(${tenantId}::uuid, ${grantId}::uuid)`,
      );
      return result.rows;
    });
    const first = rows[0];
    if (first === undefined) return undefined;
    if (!AUTHENTICATION_LEVELS.includes(first.target_level as AuthenticationLevel)) {
      throw new IdentityJobStoreError('unknown authentication level');
    }
    return {
      personId: first.grantee_person_id,
      grantCurrent: first.grant_current,
      requiredLevel: first.target_level as AuthenticationLevel,
      identities: rows
        .filter((row) => row.target_subject !== null && row.target_issuer !== null)
        .map((row) => ({
          issuer: row.target_issuer!,
          subject: row.target_subject!,
          status: row.target_status ?? 'closed',
        })),
    };
  }

  /** Refuses the grantee's tokens issued before now (core.revoke_grantee_tokens). */
  async revokeGranteeTokens(tenantId: string, grantId: string): Promise<void> {
    await withTransactionContext(this.db, NO_CONTEXT, (tx) =>
      tx.execute(sql`SELECT core.revoke_grantee_tokens(${tenantId}::uuid, ${grantId}::uuid)`),
    );
  }

  /**
   * Ends the person's memberships, locks their accounts and moves the token
   * cut-off (core.offboard_person) as the administrator who asked; returns
   * their Keycloak identities.
   */
  async offboard(
    actorPersonId: string,
    personId: string,
    reasonCode: string,
  ): Promise<ProviderIdentity[]> {
    const context = { tenantIds: [], personId: actorPersonId, scopeAll: false };
    return withTransactionContext(this.db, context, async (tx) => {
      const result = await tx.execute<{ idp_issuer_out: string; idp_subject_out: string }>(
        sql`SELECT idp_issuer_out, idp_subject_out
              FROM core.offboard_person(${personId}::uuid, ${reasonCode})`,
      );
      return result.rows.map((row) => ({
        issuer: row.idp_issuer_out,
        subject: row.idp_subject_out,
      }));
    });
  }
}
