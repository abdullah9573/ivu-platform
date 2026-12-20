import { sql } from 'drizzle-orm';
import type pg from 'pg';
import type { Database } from '../../db/clients.js';
import { withTransactionContext } from '../../db/context/transaction-context.js';
import { IDENTITY_JOB_LOCK_CLASS } from '../../db/advisory-locks.js';
import { AUTHENTICATION_LEVELS, type AuthenticationLevel } from '../principal.js';

// Database side of the identity jobs (Milestone 0 tasks 12 and 14). The jobs
// run in the worker as `app_worker` and carry IDs only (threat model OBX-6;
// review S2, D3, R2-S3). No tenant scope is taken from the job: the grant
// jobs act on what the grant row says now (core.grant_job_target,
// core.grant_needs_enrolment, core.revoke_grantee_tokens), and offboarding
// runs as the administrator named in the request row that
// core.request_offboarding() wrote in that administrator's own transaction;
// core.offboard_person() checks their grants again when the job runs, and a
// database trigger refuses any offboarding write of app_worker that a
// request consumed in the same transaction does not explain.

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

/** An offboarding request as the worker reads it. */
export interface OffboardingRequestRow {
  readonly personId: string;
  readonly actorPersonId: string;
  readonly status: 'pending' | 'consumed';
}

/** What the staff provisioning job reads about one membership (Milestone 1 task 3). */
export interface StaffProvisioningTarget {
  readonly personId: string;
  /** A live membership of origin `new_person`: the only kind that is provisioned. */
  readonly eligible: boolean;
  /** The person's account subject at the configured issuer, if recorded. */
  readonly accountSubject: string | undefined;
  /** The person has an account that is not this one (never provisioned again). */
  readonly hasOtherAccount: boolean;
  /** Ciphertext of the name and email, only while eligible and without any account. */
  readonly sealed:
    | {
        readonly dekId: string;
        readonly givenName: Buffer | null;
        readonly familyName: Buffer | null;
        readonly email: Buffer | null;
      }
    | undefined;
}

/** What the sign-out job reads about one account (Milestone 1 task 3). */
export interface AccountSessionTarget {
  readonly personId: string;
  readonly issuer: string;
  readonly subject: string;
  /** The account's current token cut-off, if any (core.accounts.tokens_revoked_before). */
  readonly tokensRevokedBefore: Date | undefined;
}

/** Thrown when the database returns a level or state the code does not know (fail closed). */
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

  /**
   * True when the grant, current now, raised its person's needed sign-in
   * level over every current grant approved before it
   * (core.grant_needs_enrolment): only then does the MFA enrolment job
   * delete factors and send a link (R2-S3).
   */
  async grantNeedsEnrolment(tenantId: string, grantId: string): Promise<boolean> {
    return withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{ needed: boolean }>(
        sql`SELECT core.grant_needs_enrolment(${tenantId}::uuid, ${grantId}::uuid) AS needed`,
      );
      return result.rows[0]?.needed === true;
    });
  }

  /** Refuses the grantee's tokens issued before now (core.revoke_grantee_tokens). */
  async revokeGranteeTokens(tenantId: string, grantId: string): Promise<void> {
    await withTransactionContext(this.db, NO_CONTEXT, (tx) =>
      tx.execute(sql`SELECT core.revoke_grantee_tokens(${tenantId}::uuid, ${grantId}::uuid)`),
    );
  }

  /** The request's person, actor and state (core.offboarding_request), or undefined. */
  async offboardingRequest(requestId: string): Promise<OffboardingRequestRow | undefined> {
    const row = await withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{
        person_id_out: string;
        actor_person_id_out: string;
        status_out: string;
      }>(
        sql`SELECT person_id_out::text, actor_person_id_out::text, status_out
              FROM core.offboarding_request(${requestId}::uuid)`,
      );
      return result.rows[0];
    });
    if (row === undefined) return undefined;
    if (row.status_out !== 'pending' && row.status_out !== 'consumed') {
      throw new IdentityJobStoreError('unknown offboarding request state');
    }
    return {
      personId: row.person_id_out,
      actorPersonId: row.actor_person_id_out,
      status: row.status_out,
    };
  }

  /**
   * Runs a pending request in one transaction whose context person is the
   * request's actor: consumes it (core.consume_offboarding_request, which
   * refuses any other actor), then ends every live membership, locks the
   * accounts and moves the token cut-off (core.offboard_person, which checks
   * the actor's grants now). Returns the person's Keycloak identities.
   */
  async runOffboardingRequest(
    requestId: string,
    actorPersonId: string,
  ): Promise<ProviderIdentity[]> {
    const context = { tenantIds: [], personId: actorPersonId, scopeAll: false };
    return withTransactionContext(this.db, context, async (tx) => {
      const consumed = await tx.execute<{ person_id_out: string; reason_code_out: string }>(
        sql`SELECT person_id_out::text, reason_code_out
              FROM core.consume_offboarding_request(${requestId}::uuid)`,
      );
      const request = consumed.rows[0];
      if (request === undefined) throw new IdentityJobStoreError('offboarding request missing');
      const result = await tx.execute<{ idp_issuer_out: string; idp_subject_out: string }>(
        sql`SELECT idp_issuer_out, idp_subject_out
              FROM core.offboard_person(${request.person_id_out}::uuid, ${request.reason_code_out})`,
      );
      return result.rows.map((row) => ({
        issuer: row.idp_issuer_out,
        subject: row.idp_subject_out,
      }));
    });
  }

  /**
   * Writes the audit event of the owner's finish command
   * (core.record_offboarding_finished: HQ stream, actor `system`, the
   * request as target; task 14 review R2-S3).
   */
  async recordOffboardingFinished(requestId: string, succeeded: boolean): Promise<void> {
    await withTransactionContext(this.db, NO_CONTEXT, (tx) =>
      tx.execute(sql`SELECT core.record_offboarding_finished(${requestId}::uuid, ${succeeded})`),
    );
  }

  /**
   * The provisioning facts of one membership (core.staff_provisioning_target,
   * task 3), or undefined for an unknown membership.
   */
  async staffProvisioningTarget(
    tenantId: string,
    membershipId: string,
    issuer: string,
  ): Promise<StaffProvisioningTarget | undefined> {
    const row = await withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{
        person_id_out: string;
        eligible_out: boolean;
        account_subject_out: string | null;
        has_other_account_out: boolean;
        dek_id_out: string | null;
        given_name_enc_out: Buffer | null;
        family_name_enc_out: Buffer | null;
        email_enc_out: Buffer | null;
      }>(
        sql`SELECT person_id_out::text, eligible_out, account_subject_out, has_other_account_out,
                   dek_id_out::text, given_name_enc_out, family_name_enc_out, email_enc_out
              FROM core.staff_provisioning_target(${tenantId}::uuid, ${membershipId}::uuid,
                                                  ${issuer})`,
      );
      return result.rows[0];
    });
    if (row === undefined) return undefined;
    return {
      personId: row.person_id_out,
      eligible: row.eligible_out,
      accountSubject: row.account_subject_out ?? undefined,
      hasOtherAccount: row.has_other_account_out,
      sealed:
        row.dek_id_out === null
          ? undefined
          : {
              dekId: row.dek_id_out,
              givenName: row.given_name_enc_out,
              familyName: row.family_name_enc_out,
              email: row.email_enc_out,
            },
    };
  }

  /** Records the created Keycloak user as the person's account (core.record_provisioned_account). */
  async recordProvisionedAccount(
    tenantId: string,
    membershipId: string,
    issuer: string,
    subject: string,
  ): Promise<string> {
    return withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{ id: string }>(
        sql`SELECT core.record_provisioned_account(${tenantId}::uuid, ${membershipId}::uuid,
                                                   ${issuer}, ${subject})::text AS id`,
      );
      const id = result.rows[0]?.id;
      if (id === undefined) throw new IdentityJobStoreError('provisioned account missing');
      return id;
    });
  }

  /** The audit evidence of a refused provisioning (core.record_staff_provisioning_refused). */
  async recordStaffProvisioningRefused(
    tenantId: string,
    membershipId: string,
    reasonCode: string,
  ): Promise<void> {
    await withTransactionContext(this.db, NO_CONTEXT, (tx) =>
      tx.execute(
        sql`SELECT core.record_staff_provisioning_refused(${tenantId}::uuid, ${membershipId}::uuid,
                                                          ${reasonCode})`,
      ),
    );
  }

  /** An account's identity and current token cut-off (core.account_session_target). */
  async accountSessionTarget(accountId: string): Promise<AccountSessionTarget | undefined> {
    const row = await withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{
        person_id_out: string;
        idp_issuer_out: string;
        idp_subject_out: string;
        revoked_before_ms: number | null;
      }>(
        sql`SELECT person_id_out::text, idp_issuer_out, idp_subject_out,
                   (extract(epoch FROM tokens_revoked_before_out) * 1000)::float8
                     AS revoked_before_ms
              FROM core.account_session_target(${accountId}::uuid)`,
      );
      return result.rows[0];
    });
    return row === undefined
      ? undefined
      : {
          personId: row.person_id_out,
          issuer: row.idp_issuer_out,
          subject: row.idp_subject_out,
          tokensRevokedBefore:
            row.revoked_before_ms === null ? undefined : new Date(row.revoked_before_ms),
        };
  }

  /**
   * The locked Keycloak identities of a consumed request's person, for a
   * retried Keycloak step; the database refuses after a rehire (R2-S1).
   */
  async offboardedIdentities(requestId: string): Promise<ProviderIdentity[]> {
    return withTransactionContext(this.db, NO_CONTEXT, async (tx) => {
      const result = await tx.execute<{ idp_issuer_out: string; idp_subject_out: string }>(
        sql`SELECT idp_issuer_out, idp_subject_out
              FROM core.offboarding_request_identities(${requestId}::uuid)`,
      );
      return result.rows.map((row) => ({
        issuer: row.idp_issuer_out,
        subject: row.idp_subject_out,
      }));
    });
  }
}

/** Thrown when another identity job of the same person holds the lock; the job is retried. */
export class IdentityJobBusyError extends Error {
  override readonly name = 'IdentityJobBusyError';

  constructor() {
    super('Another identity job of this person is running; this one is retried later');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One identity job per person at a time, across worker instances (task 12
 * review R2-N3; advisory lock key 7, apps/api/AGENTS.md). A session-level
 * advisory lock on one pooled connection held for the whole job, including
 * the Keycloak calls, which no transaction may span; the job's own database
 * work runs on other connections. The lock is released in `finally`, and a
 * lost connection releases it too. A busy lock fails the job, which BullMQ
 * retries with backoff, instead of waiting and holding a connection.
 */
export class IdentityJobLock {
  /** @param pool The app_worker pool (a separate pool from the jobs' own work). */
  constructor(private readonly pool: Pick<pg.Pool, 'connect'>) {}

  async run<T>(personId: string, work: () => Promise<T>): Promise<T> {
    if (!UUID.test(personId))
      throw new IdentityJobStoreError('person id must be a lower-case UUID');
    const client = await this.pool.connect();
    let locked = false;
    // A connection whose unlock failed is closed, never returned to the
    // pool: a session lock left on a pooled connection would block the
    // person's jobs for as long as that connection lives.
    let discard = false;
    try {
      const result = await client.query<{ locked: boolean }>(
        'SELECT pg_catalog.pg_try_advisory_lock($1::int, pg_catalog.hashtext($2)) AS locked',
        [IDENTITY_JOB_LOCK_CLASS, personId],
      );
      locked = result.rows[0]?.locked === true;
      if (!locked) throw new IdentityJobBusyError();
      return await work();
    } finally {
      if (locked) {
        const unlocked = await client
          .query<{ unlocked: boolean }>(
            'SELECT pg_catalog.pg_advisory_unlock($1::int, pg_catalog.hashtext($2)) AS unlocked',
            [IDENTITY_JOB_LOCK_CLASS, personId],
          )
          .then(
            (result) => result.rows[0]?.unlocked === true,
            () => false,
          );
        discard = !unlocked;
      }
      client.release(discard);
    }
  }
}
