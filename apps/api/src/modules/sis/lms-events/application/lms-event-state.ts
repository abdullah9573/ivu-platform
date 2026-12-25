import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';

// The campus state behind the SRS §19 events (Milestone 2 task 16; migration
// 20270112000100), for the classroom jobs. Events carry IDs only (OBX-2), so
// a consumer re-reads the state here, with HQ in scope only (the events run
// on HQ's stream). `version` counts the record's queued changes in the same
// snapshot, so the classroom keeps only the newest state it has seen.

/** One course enrollment's roster facts. */
export interface CourseEnrollmentRosterState {
  readonly courseEnrollmentId: string;
  /** HQ: the tenant the job must run in. */
  readonly tenantId: string;
  /** The tenant that delivers the enrollment (history, D4), for the roster wall. */
  readonly deliveringTenantId: string;
  readonly studentId: string;
  readonly courseOfferingId: string;
  readonly status: string;
  /** The section the enrollment is in now; null once ended or between sections. */
  readonly sectionId: string | null;
  readonly version: number;
}

/** One course offering's delivery facts. */
export interface CourseOfferingLmsState {
  readonly courseOfferingId: string;
  /** HQ: the tenant the job must run in. */
  readonly tenantId: string;
  readonly courseVersionId: string;
  readonly sessionId: string;
  readonly deliveryMode: string;
  readonly version: number;
}

/**
 * The roster facts of one course enrollment, or null when HQ is not in the
 * transaction's scope or the enrollment does not exist.
 */
export async function readCourseEnrollmentRosterState(
  tx: ContextTransaction,
  courseEnrollmentId: string,
): Promise<CourseEnrollmentRosterState | null> {
  const result = await tx.execute<{
    course_enrollment_id: string;
    tenant_id: string;
    delivering_tenant_id: string;
    student_id: string;
    course_offering_id: string;
    status: string;
    section_id: string | null;
    version: string;
  }>(
    sql`SELECT s.course_enrollment_id::text, s.tenant_id::text,
               s.delivering_tenant_id::text, s.student_id::text,
               s.course_offering_id::text, s.status, s.section_id::text, s.version::text
          FROM sis.course_enrollment_roster_state(${courseEnrollmentId}::uuid) s`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    courseEnrollmentId: row.course_enrollment_id,
    tenantId: row.tenant_id,
    deliveringTenantId: row.delivering_tenant_id,
    studentId: row.student_id,
    courseOfferingId: row.course_offering_id,
    status: row.status,
    sectionId: row.section_id,
    version: Number(row.version),
  };
}

/**
 * The delivery facts of one course offering, or null when HQ is not in the
 * transaction's scope or the offering does not exist.
 */
export async function readCourseOfferingLmsState(
  tx: ContextTransaction,
  courseOfferingId: string,
): Promise<CourseOfferingLmsState | null> {
  const result = await tx.execute<{
    course_offering_id: string;
    tenant_id: string;
    course_version_id: string;
    session_id: string;
    delivery_mode: string;
    version: string;
  }>(
    sql`SELECT s.course_offering_id::text, s.tenant_id::text, s.course_version_id::text,
               s.session_id::text, s.delivery_mode, s.version::text
          FROM sis.course_offering_lms_state(${courseOfferingId}::uuid) s`,
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    courseOfferingId: row.course_offering_id,
    tenantId: row.tenant_id,
    courseVersionId: row.course_version_id,
    sessionId: row.session_id,
    deliveryMode: row.delivery_mode,
    version: Number(row.version),
  };
}
