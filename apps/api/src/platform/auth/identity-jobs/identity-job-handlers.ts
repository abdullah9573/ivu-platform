import { UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import type { AlertSink } from '../../alerts/alerts.js';
import type { ContextTransaction } from '../../db/context/transaction-context.js';
import { HQ_TENANT_ID } from '../../db/hq-tenant.js';
import type { ConsumerQueue, EventSubscription } from '../../jobs/domain-event-consumer.js';
import type {
  ExhaustedAlertCode,
  TenantJobHandler,
  TenantSourceRow,
} from '../../jobs/tenant-job-worker.js';
import type { IdentityJobLock } from './identity-job-store.js';
import type { LoginPolicySyncJob, MfaEnrolmentJob } from './mfa-enrolment-job.js';
import { IdentityJobBusyError } from './identity-job-store.js';
import {
  isDatabaseRefusal,
  isRehireRefusal,
  OffboardingIncompleteError,
  OffboardingRequestMissingError,
  type OffboardingJob,
} from './offboarding-job.js';

// The identity jobs in the worker (Milestone 0 task 14; decision log
// 2026-12-19, task 12 review rows R2-S3 and R2-N3, task 10 row R6-S2;
// threat model IDN-1, IDN-4, OBX-6, VK-2, TOP-5). The domain-event consumer
// turns three outbox events into tenant jobs on their own queue, once per
// event id (job id `identity-jobs--<event id>`):
//
//   core.role_grant.approved    -> MFA enrolment    (source: the grant)
//   core.role_grant.revoked     -> login-policy sync (source: the grant)
//   core.offboarding.requested  -> offboarding      (source: the request)
//
// Each job re-reads its source row in a transaction scoped to the job's
// tenant (TenantJobWorker, VK-2), then does its work after that transaction,
// because it calls Keycloak and opens transactions of its own (task 13
// review R3-S1). The work holds the person's IdentityJobLock (advisory key
// 7), so the jobs of one person run one at a time (R2-N3).

/** The tenant job queue of the identity jobs. */
export const IDENTITY_JOBS_QUEUE = 'identity-jobs';

/**
 * Attempts of an identity job: the first run and 9 retries. With
 * TenantJobQueue's exponential backoff from 1 s (BullMQ: 2^(n-1) s before
 * retry n) the retries wait 1 + 2 + ... + 256 = 511 s, about 8.5 minutes
 * (IDENTITY_JOB_RETRY_WINDOW_MS; a test computes it with BullMQ's formula).
 */
export const IDENTITY_JOB_ATTEMPTS = 10;

/** The waits between the attempts of an identity job, in all (task 14 review R2-DN1). */
export const IDENTITY_JOB_RETRY_WINDOW_MS = 511_000;

/**
 * core.request_offboarding() publishes a pending request again when its
 * event is older than this (`interval '10 minutes'` in migration
 * 20261219002800): the retry window plus a margin for the runs themselves,
 * so a job is rarely still retrying, and a double run is harmless: the
 * request is consumed once and the Keycloak step is idempotent (R2-S2,
 * R3-DN4; a test compares them).
 */
export const OFFBOARDING_REPUBLISH_AFTER_MS = 600_000;

/** Job names of the identity jobs. */
export const IDENTITY_JOBS = {
  mfaEnrolment: 'identity.mfa-enrolment',
  loginPolicySync: 'identity.login-policy-sync',
  offboarding: 'identity.offboarding',
} as const;

/**
 * The alert of an identity job whose retries are all used up (task 14
 * review D2, S1): a person may be left without their enrolment link, or
 * still enabled at Keycloak after the database step of their offboarding
 * (the runbook docs/runbooks/identity-jobs.md says what to do).
 */
export const IDENTITY_JOB_EXHAUSTED_ALERTS: Readonly<Record<string, ExhaustedAlertCode>> = {
  [IDENTITY_JOBS.mfaEnrolment]: 'identity-mfa-enrolment-failed',
  [IDENTITY_JOBS.loginPolicySync]: 'identity-login-policy-sync-failed',
  // After the database step (Keycloak failed) the request is consumed and
  // the owner command finishes it; before it the request is still pending
  // and the same administrator asks again after the retry window (R2-S2).
  [IDENTITY_JOBS.offboarding]: (error) =>
    error instanceof Error && error.name === 'OffboardingIncompleteError'
      ? 'identity-offboarding-incomplete'
      : 'identity-offboarding-pending',
};

/** Consumer name in the job ids, so each event starts each identity job once. */
const CONSUMER = 'identity-jobs';

/** The events that start identity jobs, queued on `queue`. */
export function identityJobSubscriptions(queue: ConsumerQueue): readonly EventSubscription[] {
  return [
    {
      consumer: CONSUMER,
      eventTypes: ['core.role_grant.approved'],
      jobName: IDENTITY_JOBS.mfaEnrolment,
      sourceId: (event) => event.aggregateId,
      queue,
    },
    {
      consumer: CONSUMER,
      eventTypes: ['core.role_grant.revoked'],
      jobName: IDENTITY_JOBS.loginPolicySync,
      sourceId: (event) => event.aggregateId,
      queue,
    },
    {
      consumer: CONSUMER,
      eventTypes: ['core.offboarding.requested'],
      jobName: IDENTITY_JOBS.offboarding,
      sourceId: (event) => event.aggregateId,
      queue,
    },
  ];
}

/** What the handlers run. */
export interface IdentityJobRunners {
  readonly mfaEnrolment: Pick<MfaEnrolmentJob, 'run'>;
  readonly loginPolicySync: Pick<LoginPolicySyncJob, 'run'>;
  readonly offboarding: Pick<OffboardingJob, 'run' | 'statusOf'>;
  readonly lock: Pick<IdentityJobLock, 'run'>;
  readonly alert: AlertSink;
}

interface GrantRow extends TenantSourceRow {
  readonly grantId: string;
  readonly personId: string;
}

interface OffboardingRow extends TenantSourceRow {
  readonly requestId: string;
  readonly personId: string;
}

/** Reads the grant and its grantee under RLS in the job's tenant (the authz sync's read). */
async function loadGrant(tx: ContextTransaction, grantId: string): Promise<GrantRow | null> {
  const rows = await tx.execute<{ tenant_id: string; person_id: string }>(
    sql`SELECT g.tenant_id::text, m.person_id::text
          FROM core.role_grants g
          JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
         WHERE g.id = ${grantId}::uuid`,
  );
  const row = rows.rows[0];
  return row === undefined ? null : { tenantId: row.tenant_id, grantId, personId: row.person_id };
}

/** The handlers for a TenantJobWorker on the app_worker database. */
export function identityJobHandlers(
  runners: IdentityJobRunners,
): readonly TenantJobHandler<TenantSourceRow>[] {
  const mfaEnrolment: TenantJobHandler<GrantRow> = {
    jobName: IDENTITY_JOBS.mfaEnrolment,
    load: loadGrant,
    async handle() {},
    async afterCommit(row) {
      await runners.lock.run(row.personId, () =>
        runners.mfaEnrolment.run({ tenantId: row.tenantId, grantId: row.grantId }),
      );
    },
  };
  const loginPolicySync: TenantJobHandler<GrantRow> = {
    jobName: IDENTITY_JOBS.loginPolicySync,
    load: loadGrant,
    async handle() {},
    async afterCommit(row) {
      await runners.lock.run(row.personId, () =>
        runners.loginPolicySync.run({ tenantId: row.tenantId, grantId: row.grantId }),
      );
    },
  };
  // The request row is HQ-operational (kind G) and its events are on the
  // HQ tenant; it is read through the definer function, as the job runs.
  const offboarding: TenantJobHandler<OffboardingRow> = {
    jobName: IDENTITY_JOBS.offboarding,
    async load(tx, requestId) {
      const rows = await tx.execute<{ person_id_out: string }>(
        sql`SELECT person_id_out::text FROM core.offboarding_request(${requestId}::uuid)`,
      );
      const row = rows.rows[0];
      return row === undefined
        ? null
        : { tenantId: HQ_TENANT_ID, requestId, personId: row.person_id_out };
    },
    async handle() {},
    async afterCommit(row) {
      try {
        await runners.lock.run(row.personId, () =>
          runners.offboarding.run({ requestId: row.requestId }),
        );
      } catch (error) {
        // Rehired since the database step (R3-N2): expected, nothing to do;
        // the person keeps working and is never disabled again.
        if (isRehireRefusal(error)) {
          runners.alert({
            source: 'identity',
            code: 'identity-offboarding-rehired',
            subject: row.requestId,
            message: 'the person was rehired after the offboarding; the Keycloak step is skipped',
          });
          throw new UnrecoverableError('identity-offboarding-rehired');
        }
        // A refusal by the database (the actor lost the permission, the
        // person is a learner or works elsewhere) or a missing request never
        // succeeds on a retry: stop, and say so (IDs only).
        if (error instanceof OffboardingRequestMissingError || isDatabaseRefusal(error)) {
          runners.alert({
            source: 'identity',
            code: 'identity-offboarding-refused',
            subject: row.requestId,
            message: 'an offboarding request was refused by the database; it is not retried',
          });
          throw new UnrecoverableError('identity-offboarding-refused');
        }
        // Another job of the person held the lock: whether this one is
        // pending or incomplete depends on the request, so the alert of a
        // last attempt names the right state (R3-S1).
        if (error instanceof IdentityJobBusyError) {
          const status = await runners.offboarding
            .statusOf({ requestId: row.requestId })
            .catch(() => undefined);
          if (status === 'consumed') throw new OffboardingIncompleteError({ cause: error });
        }
        throw error;
      }
    },
  };
  return [
    mfaEnrolment,
    loginPolicySync,
    offboarding,
  ] as readonly TenantJobHandler<TenantSourceRow>[];
}
