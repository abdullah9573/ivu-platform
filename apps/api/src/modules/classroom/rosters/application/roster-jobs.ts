import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type ContextDatabase,
  type ContextTransaction,
  type TenantJobHandler,
} from '../../../../platform/index.js';
import {
  readCourseEnrollmentRosterState,
  readCourseOfferingLmsState,
  type CourseEnrollmentRosterState,
  type CourseOfferingLmsState,
} from '../../../sis/index.js';

// The idempotent consumers of the SRS §19 campus events (Milestone 2 task
// 16; database design D9, D13; threat model OBX-4; migrations 20270112000100
// and 20270112000200). For every job, as app_worker:
//
// 1. load (the job's transaction, scoped to the job's tenant only): every
//    campus event runs on HQ's stream, and the sis definer returns nothing
//    without HQ in scope, so TenantJobWorker refuses a job of any other
//    tenant (a forged or stale job never acts outside HQ's record);
// 2. afterCommit, in a classroom transaction of its own (never sis and
//    classroom in one transaction, D9): apply the state through the
//    classroom definer, which keeps only a version newer than the one it
//    holds. A replayed, duplicated or reordered event therefore changes
//    nothing, and an ended enrollment leaves the roster in that one step.

const logger = new Logger('ClassroomRosters');

/** The roster job: one course enrollment's roster state. */
export const ROSTER_SYNC_JOB = 'classroom.sync-roster';
/** The offering job: one course offering's delivery facts. */
export const OFFERING_SYNC_JOB = 'classroom.sync-offering';

/** What the apply definers answered. */
export type ProjectionOutcome = 'applied' | 'unchanged';

/** Applies one course enrollment's roster state in a classroom transaction. */
export async function applyRosterState(
  db: ContextDatabase,
  state: CourseEnrollmentRosterState,
): Promise<ProjectionOutcome> {
  return withTransactionContext(
    db,
    { tenantIds: [state.tenantId], personId: null, scopeAll: false },
    async (tx) => {
      const result = await tx.execute<{ outcome: ProjectionOutcome }>(
        sql`SELECT classroom.apply_roster_state(
                     ${state.courseEnrollmentId}::uuid, ${state.version}::bigint,
                     ${state.studentId}::uuid, ${state.courseOfferingId}::uuid,
                     ${state.deliveringTenantId}::uuid,
                     ${state.status}::text, ${state.sectionId}::uuid) AS outcome`,
      );
      return result.rows[0]!.outcome;
    },
  );
}

/** Applies one course offering's delivery facts in a classroom transaction. */
export async function applyOfferingState(
  db: ContextDatabase,
  state: CourseOfferingLmsState,
): Promise<ProjectionOutcome> {
  return withTransactionContext(
    db,
    { tenantIds: [state.tenantId], personId: null, scopeAll: false },
    async (tx) => {
      const result = await tx.execute<{ outcome: ProjectionOutcome }>(
        sql`SELECT classroom.apply_offering_state(
                     ${state.courseOfferingId}::uuid, ${state.version}::bigint,
                     ${state.courseVersionId}::uuid, ${state.sessionId}::uuid,
                     ${state.deliveryMode}::text) AS outcome`,
      );
      return result.rows[0]!.outcome;
    },
  );
}

/** The roster job handler for the worker. */
export function rosterSyncHandler(
  db: ContextDatabase,
): TenantJobHandler<CourseEnrollmentRosterState> {
  return {
    jobName: ROSTER_SYNC_JOB,
    load: (tx: ContextTransaction, courseEnrollmentId: string) =>
      readCourseEnrollmentRosterState(tx, courseEnrollmentId),
    handle: () => Promise.resolve(),
    afterCommit: async (state) => {
      const outcome = await applyRosterState(db, state);
      logger.debug({ code: `classroom.roster_${outcome}` }, 'Roster state handled');
    },
  };
}

/** The offering job handler for the worker. */
export function offeringSyncHandler(db: ContextDatabase): TenantJobHandler<CourseOfferingLmsState> {
  return {
    jobName: OFFERING_SYNC_JOB,
    load: (tx: ContextTransaction, courseOfferingId: string) =>
      readCourseOfferingLmsState(tx, courseOfferingId),
    handle: () => Promise.resolve(),
    afterCommit: async (state) => {
      const outcome = await applyOfferingState(db, state);
      logger.debug({ code: `classroom.offering_${outcome}` }, 'Offering state handled');
    },
  };
}
