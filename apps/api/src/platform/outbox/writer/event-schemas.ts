// Registered outbox event types (database design D13; threat model OBX-1,
// OBX-2, TOP-8). Events are thin: every payload key holds an ID or a code,
// never personal data or free text. The writer refuses an unregistered type
// or a payload that breaks its schema, and the database insert guard
// (app.outbox_insert_guard) repeats the IDs-and-codes rule for any writer.

/**
 * What a payload value may be: a UUID, or a short code without spaces or '@'.
 * The pattern cannot tell a code from a phone or ID number, so every new
 * field is reviewed here (review N-1): codes are enumerated values such as a
 * type or a status, never values typed by a person.
 */
export type OutboxFieldKind = 'uuid' | 'code';

/** The schema of one event type and version: every key is required. */
export interface OutboxEventSchema {
  readonly eventType: string;
  readonly schemaVersion: number;
  readonly aggregateType: string;
  readonly fields: Readonly<Record<string, OutboxFieldKind>>;
}

/** Plain payload of a registered event: IDs and codes only. */
export type OutboxPayload = Readonly<Record<string, string>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The same code shape the database guard accepts for string values. */
const CODE = /^[A-Za-z0-9_.:+/-]{1,128}$/;

/**
 * The kinds of message an applicant gets about offers, decisions and appeals
 * (Milestone 1 task 27, CMS-ADM-04): one outbox event type each,
 * `admissions.applicant_notice.<kind>`.
 */
export const APPLICANT_NOTICE_KINDS = [
  'offer_issued',
  'offer_accepted',
  'offer_declined',
  'offer_expired',
  'offer_withdrawn',
  'condition_decided',
  'application_under_review',
  'application_waitlisted',
  'application_rejected',
  'appeal_received',
  'appeal_upheld',
  'appeal_dismissed',
] as const;

/** One kind of applicant notice. */
export type ApplicantNoticeKind = (typeof APPLICANT_NOTICE_KINDS)[number];

/**
 * The kinds of renewal message (Milestone 1 task 50, FMS-10): one outbox
 * event type each, `franchise.renewal_notice.<kind>`.
 */
export const RENEWAL_NOTICE_KINDS = [
  'renewal_reminder',
  'agreement_lapsed',
  'remediation_overdue',
] as const;

/** One kind of renewal notice. */
export type RenewalNoticeKind = (typeof RENEWAL_NOTICE_KINDS)[number];

/**
 * Every event type a module may write, keyed `<event type>@<version>`. The
 * tenant-tree events are written by the database trigger
 * core.outbox_tenant_tree_change() (migration 20261219000400) and are listed
 * here so consumers validate them with the same schema.
 */
export const OUTBOX_EVENT_SCHEMAS: Readonly<Record<string, OutboxEventSchema>> = {
  'core.tenant.created@1': {
    eventType: 'core.tenant.created',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', parent_tenant_id: 'uuid', tenant_type: 'code' },
  },
  'core.tenant.reparented@1': {
    eventType: 'core.tenant.reparented',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', old_parent_tenant_id: 'uuid', new_parent_tenant_id: 'uuid' },
  },
  // Membership, grant and account changes, written by the database trigger
  // core.outbox_identity_change() (migration 20261219002200, task 13). The
  // OpenFGA tuple sync consumes the membership and grant events.
  'core.membership.created@1': {
    eventType: 'core.membership.created',
    schemaVersion: 1,
    aggregateType: 'core.membership',
    fields: { membership_id: 'uuid', person_id: 'uuid', status: 'code' },
  },
  'core.membership.changed@1': {
    eventType: 'core.membership.changed',
    schemaVersion: 1,
    aggregateType: 'core.membership',
    fields: { membership_id: 'uuid', person_id: 'uuid', status: 'code' },
  },
  'core.role_grant.approved@1': {
    eventType: 'core.role_grant.approved',
    schemaVersion: 1,
    aggregateType: 'core.role_grant',
    fields: {
      grant_id: 'uuid',
      membership_id: 'uuid',
      person_id: 'uuid',
      role_code: 'code',
      status: 'code',
    },
  },
  'core.role_grant.revoked@1': {
    eventType: 'core.role_grant.revoked',
    schemaVersion: 1,
    aggregateType: 'core.role_grant',
    fields: {
      grant_id: 'uuid',
      membership_id: 'uuid',
      person_id: 'uuid',
      role_code: 'code',
      status: 'code',
    },
  },
  'core.account.status_changed@1': {
    eventType: 'core.account.status_changed',
    schemaVersion: 1,
    aggregateType: 'core.account',
    fields: { account_id: 'uuid', person_id: 'uuid', status: 'code' },
  },
  // Role catalog changes (trigger core.outbox_role_catalog_change(),
  // migration 20261219002600): the OpenFGA sync re-syncs the role's holders.
  'core.role.access_changed@1': {
    eventType: 'core.role.access_changed',
    schemaVersion: 1,
    aggregateType: 'core.role',
    fields: { role_id: 'uuid' },
  },
  'core.account.tokens_revoked@1': {
    eventType: 'core.account.tokens_revoked',
    schemaVersion: 1,
    aggregateType: 'core.account',
    fields: { account_id: 'uuid', person_id: 'uuid' },
  },
  // An administrator asked to send the account setup link again (Milestone 1
  // task 3 review D4): written by core.request_staff_setup_link() (migration
  // 20261220000300); the worker's provisioning job re-reads the membership.
  'core.staff.setup_link_requested@1': {
    eventType: 'core.staff.setup_link_requested',
    schemaVersion: 1,
    aggregateType: 'core.membership',
    fields: { membership_id: 'uuid', person_id: 'uuid' },
  },
  // An administrator asked for a person's offboarding (task 14, R2-S3):
  // written by core.request_offboarding() (migration 20261219002800); the
  // worker's offboarding job reads the request row, never the payload alone.
  'core.offboarding.requested@1': {
    eventType: 'core.offboarding.requested',
    schemaVersion: 1,
    aggregateType: 'core.offboarding_request',
    fields: { request_id: 'uuid', person_id: 'uuid', reason_code: 'code' },
  },
  // The franchise lifecycle (Milestone 1 task 15, migration 20261221150000),
  // written by core.set_tenant_status() and its approval functions on the
  // franchise's own tenant. `core.tenant.activated` is the SRS
  // FranchiseActivated event (go-live only), `core.tenant.reinstated` the
  // return from a suspension, and `core.tenant.suspended` the SRS
  // FranchiseSuspended event.
  // Consumers re-read core.tenant_status_changes, never the payload alone.
  'core.tenant.status_changed@1': {
    eventType: 'core.tenant.status_changed',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: {
      tenant_id: 'uuid',
      change_id: 'uuid',
      from_status: 'code',
      to_status: 'code',
      reason_code: 'code',
    },
  },
  'core.tenant.activated@1': {
    eventType: 'core.tenant.activated',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid' },
  },
  'core.tenant.reinstated@1': {
    eventType: 'core.tenant.reinstated',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid' },
  },
  'core.tenant.suspended@1': {
    eventType: 'core.tenant.suspended',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid', reason_code: 'code' },
  },
  'core.tenant.status_change_requested@1': {
    eventType: 'core.tenant.status_change_requested',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid', to_status: 'code' },
  },
  'core.tenant.status_change_rejected@1': {
    eventType: 'core.tenant.status_change_rejected',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid', reason_code: 'code' },
  },
  'core.tenant.suspension_reviewed@1': {
    eventType: 'core.tenant.suspension_reviewed',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    fields: { tenant_id: 'uuid', change_id: 'uuid', outcome: 'code' },
  },
  // A staff invitation was made (Milestone 2 task 3): the notification job
  // emails it once, with a one-time code made at send time; it re-reads the
  // invitation row, never the payload alone.
  'core.invitation.created@1': {
    eventType: 'core.invitation.created',
    schemaVersion: 1,
    aggregateType: 'core.invitation',
    fields: { invitation_id: 'uuid' },
  },
  // A security auditor is to be told about a requested removal of an HQ
  // privileged holder (Milestone 1 task 4): one event per alert row, written
  // by core.request_privileged_removal() (migration 20261221040000); the
  // email job re-reads the alert row, never the payload alone.
  'core.privileged_removal.alert@1': {
    eventType: 'core.privileged_removal.alert',
    schemaVersion: 1,
    aggregateType: 'core.privileged_removal_alert',
    fields: { alert_id: 'uuid', request_id: 'uuid' },
  },
  // A request expired a suspected-takeover removal nobody decided (Milestone
  // 1 task 4, review round 3): the worker raises the alert
  // `identity-privileged-removal-unanswered`, as the expiry sweep does.
  'core.privileged_removal.expired_unanswered@1': {
    eventType: 'core.privileged_removal.expired_unanswered',
    schemaVersion: 1,
    aggregateType: 'core.privileged_removal_request',
    fields: { request_id: 'uuid' },
  },
  // A security auditor is to review an ended break-glass grant, or to know
  // of a bulk export request (Milestone 1 task 57; TEN-05, threat model Q-6):
  // one event per alert row, written by core.open_break_glass_reviews() and
  // core.request_data_export() (migration 20261223170000); the email job
  // re-reads the alert row, never the payload alone.
  'core.break_glass.review_due@1': {
    eventType: 'core.break_glass.review_due',
    schemaVersion: 1,
    aggregateType: 'core.hq_access_alert',
    fields: { alert_id: 'uuid', review_id: 'uuid' },
  },
  'core.data_export.bulk_requested@1': {
    eventType: 'core.data_export.bulk_requested',
    schemaVersion: 1,
    aggregateType: 'core.hq_access_alert',
    fields: { alert_id: 'uuid', export_id: 'uuid' },
  },
  // A safeguarding case was routed or assigned to an officer (Milestone 1
  // task 45, OPS-09): one event per case and recipient, written by the
  // services definers (migration 20261224300500); the email job re-reads the
  // alert row and sends only "new case, sign in" with the case id.
  'services.safeguarding_case.assigned@1': {
    eventType: 'services.safeguarding_case.assigned',
    schemaVersion: 1,
    aggregateType: 'services.case_alert',
    fields: { alert_id: 'uuid' },
  },
  // An accepted applicant is not enrolled yet (Milestone 1 task 28, owner
  // decision 2026-12-24): the worker publishes each sis.enrollment_alerts
  // row on its tenant, one event type per audience (each has its own
  // template); the notification job re-reads the alert, never the payload.
  'sis.enrollment_alert.franchise@1': {
    eventType: 'sis.enrollment_alert.franchise',
    schemaVersion: 1,
    aggregateType: 'sis.enrollment_alert',
    fields: { alert_id: 'uuid' },
  },
  'sis.enrollment_alert.hq@1': {
    eventType: 'sis.enrollment_alert.hq',
    schemaVersion: 1,
    aggregateType: 'sis.enrollment_alert',
    fields: { alert_id: 'uuid' },
  },
  // A refund succeeded (Milestone 2 task 6, CMS-FIN-03): the worker
  // publishes each finance.refund_notices row on the refund's book; the
  // notification job re-reads the notice, never the payload.
  'finance.refund_notice.succeeded@1': {
    eventType: 'finance.refund_notice.succeeded',
    schemaVersion: 1,
    aggregateType: 'finance.refund_notice',
    fields: { notice_id: 'uuid' },
  },
  // A student's transfer is complete (Milestone 1 task 30, OPS-06): the
  // worker publishes each sis.transfer_notices row on the receiving
  // franchise; the notification job re-reads the notice, never the payload.
  'sis.transfer_notice.completed@1': {
    eventType: 'sis.transfer_notice.completed',
    schemaVersion: 1,
    aggregateType: 'sis.transfer_notice',
    fields: { notice_id: 'uuid' },
  },
  // A held accepted applicant's intake closes soon (Milestone 1 task 28c):
  // the worker publishes each sis.enrollment_window_alerts row on HQ; the
  // notification job re-reads the alert, never the payload.
  'sis.enrollment_window_alert.hq@1': {
    eventType: 'sis.enrollment_window_alert.hq',
    schemaVersion: 1,
    aggregateType: 'sis.enrollment_window_alert',
    fields: { alert_id: 'uuid' },
  },
  // The campus-to-learning events of SRS §19 (Milestone 2 task 16): the
  // worker publishes each sis.lms_events row (queued by triggers on course
  // enrollments, section memberships and course offerings). Thin: the
  // classroom jobs re-read the state through the sis definers, whose version
  // makes a replayed or reordered event change nothing.
  // All on HQ's stream (the academic record is HQ's).
  // `sis.course_enrollment.created` is EnrollmentCreated;
  // `sis.course_enrollment.changed` an enrollment that ended or changed
  // section; `sis.course_offering.opened` a new offering open for delivery.
  // CoursePublished is the curriculum release of task M2-24, which adds it.
  'sis.course_enrollment.created@1': {
    eventType: 'sis.course_enrollment.created',
    schemaVersion: 1,
    aggregateType: 'sis.course_enrollment',
    fields: { course_enrollment_id: 'uuid' },
  },
  'sis.course_enrollment.changed@1': {
    eventType: 'sis.course_enrollment.changed',
    schemaVersion: 1,
    aggregateType: 'sis.course_enrollment',
    fields: { course_enrollment_id: 'uuid' },
  },
  'sis.course_offering.opened@1': {
    eventType: 'sis.course_offering.opened',
    schemaVersion: 1,
    aggregateType: 'sis.course_offering',
    fields: { course_offering_id: 'uuid' },
  },
  // The uploader said a file's upload is done (Milestone 1 task 6): written
  // by the complete route in the same transaction; the worker's verification
  // job re-reads the file row and checks the object itself.
  'core.file.uploaded@1': {
    eventType: 'core.file.uploaded',
    schemaVersion: 1,
    aggregateType: 'core.file',
    fields: { file_id: 'uuid' },
  }, // An applicant must hear of an offer, decision or appeal step (Milestone 1
  // task 27): the worker publishes each admissions.applicant_notices row
  // once committed (admissions-applicant-notices); the email job re-reads
  // the notice, never the payload alone.
  ...Object.fromEntries(
    APPLICANT_NOTICE_KINDS.map((kind) => [
      `admissions.applicant_notice.${kind}@1`,
      {
        eventType: `admissions.applicant_notice.${kind}`,
        schemaVersion: 1,
        aggregateType: 'admissions.applicant_notice',
        fields: { notice_id: 'uuid' },
      },
    ]),
  ),
  // A franchise owner or HQ must hear of a renewal reminder, a lapse or an
  // overdue remediation item (Milestone 1 task 50, FMS-10): the worker
  // publishes each franchise.renewal_notices row once committed
  // (franchise-renewal-notices); the email job re-reads the notice.
  ...Object.fromEntries(
    RENEWAL_NOTICE_KINDS.map((kind) => [
      `franchise.renewal_notice.${kind}@1`,
      {
        eventType: `franchise.renewal_notice.${kind}`,
        schemaVersion: 1,
        aggregateType: 'franchise.renewal_notice',
        fields: { notice_id: 'uuid' },
      },
    ]),
  ),
};

/** Error codes of payload validation; messages never echo a value (TOP-8). */
export type OutboxPayloadErrorCode =
  | 'outbox.event_unregistered'
  | 'outbox.aggregate_type_mismatch'
  | 'outbox.payload_key_unknown'
  | 'outbox.payload_key_missing'
  | 'outbox.payload_value_invalid';

/** Thrown when an event breaks its registered schema. */
export class OutboxPayloadError extends Error {
  override readonly name = 'OutboxPayloadError';

  constructor(readonly code: OutboxPayloadErrorCode) {
    super(code);
  }
}

/** The registered schema of an event type and version, if any. */
export function outboxEventSchema(
  eventType: string,
  schemaVersion: number,
  schemas: Readonly<Record<string, OutboxEventSchema>> = OUTBOX_EVENT_SCHEMAS,
): OutboxEventSchema | undefined {
  return schemas[`${eventType}@${schemaVersion}`];
}

/**
 * Checks an event against its registered schema: known type and version,
 * the registered aggregate type, exactly the registered keys, and each value
 * a UUID or a code. Returns the schema; throws OutboxPayloadError otherwise.
 */
export function validateOutboxPayload(
  eventType: string,
  schemaVersion: number,
  aggregateType: string,
  payload: unknown,
  schemas: Readonly<Record<string, OutboxEventSchema>> = OUTBOX_EVENT_SCHEMAS,
): OutboxEventSchema {
  const schema = outboxEventSchema(eventType, schemaVersion, schemas);
  if (schema === undefined) throw new OutboxPayloadError('outbox.event_unregistered');
  if (schema.aggregateType !== aggregateType) {
    throw new OutboxPayloadError('outbox.aggregate_type_mismatch');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new OutboxPayloadError('outbox.payload_value_invalid');
  }
  const values = payload as Record<string, unknown>;
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(schema.fields, key)) {
      throw new OutboxPayloadError('outbox.payload_key_unknown');
    }
  }
  for (const [key, kind] of Object.entries(schema.fields)) {
    if (!Object.hasOwn(values, key)) throw new OutboxPayloadError('outbox.payload_key_missing');
    const value = values[key];
    const pattern = kind === 'uuid' ? UUID : CODE;
    if (typeof value !== 'string' || !pattern.test(value)) {
      throw new OutboxPayloadError('outbox.payload_value_invalid');
    }
  }
  return schema;
}
