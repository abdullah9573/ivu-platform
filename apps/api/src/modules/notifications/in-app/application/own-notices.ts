import { sql } from 'drizzle-orm';
import type { EmailDeliveryStatus, InAppNotification, MarkAllReadRequest } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextDatabase,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
  type CallerAccess,
  type TransactionContext,
} from '../../../../platform/index.js';
import { templateKey } from '../../templates/domain/email-templates.js';
import {
  IN_APP_AUDIENCES,
  IN_APP_TEMPLATES,
  inAppContentHash,
  renderInApp,
  type InAppTemplateContent,
} from '../../templates/domain/in-app-templates.js';

// The person's own in-app notices (Milestone 1 task 59; CMS-AWARD-05; data
// model 2.15; database design D3, D4, D13). Every read and write runs as
// app_api in self scope (no tenant, the caller's person): row-level security
// shows only the caller's notices, from whichever tenant wrote them, and the
// status of the caller's own email deliveries; nothing else. A notice is
// rendered here from its pinned template version and typed values. A notice
// of a role-bound message type (IN_APP_AUDIENCES) is shown only while the
// reader still holds that role on the notice's tenant (owner decision
// 2026-12-22, least privilege): hidden, never deleted.
//
// Marking read is idempotent (SRS §19, D13): the key lives in
// notifications.idempotency_keys on the HQ tenant (self scope, data model
// 2.18), because one transaction may not touch two module schemas (D9).

/** Thrown when the notice is not the caller's (or does not exist): 404. */
export class NoticeNotFoundError extends Error {
  override readonly name = 'NoticeNotFoundError';
}

/** Thrown when a stored notice no longer matches reviewed code (a deploy bug): 500. */
export class NoticeTemplateMismatchError extends Error {
  override readonly name = 'NoticeTemplateMismatchError';
}

/** Counts stop here: the top bar shows "1000" at most. */
export const UNREAD_COUNT_CAP = 1000;

/** The resource type of a notice in idempotency keys. */
const NOTICE_RESOURCE = 'notifications.in_app_notice';

interface NoticeRecord extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  code: string;
  topic: string;
  mandatory: boolean;
  version_no: number;
  locale: string;
  body_sha256: Buffer;
  subject_type: string;
  subject_id: string;
  variables: Record<string, unknown>;
  created_at: Date;
  read_at: Date | null;
  email_status: string | null;
}

/** The self scope of a person: no tenant, only their own rows (D4). */
export function selfScope(personId: string): TransactionContext {
  return { tenantIds: [], personId, scopeAll: false };
}

/**
 * The roles the reader holds now, as `<tenant id>|<role code>`, from the
 * policy guard's caller context (current, approved, unrevoked grants;
 * suspended privileged grants already left out). Decides which notices of
 * a role-bound message type the reader still sees (IN_APP_AUDIENCES).
 */
export interface NoticeAudience {
  readonly heldRoles: ReadonlySet<string>;
}

/** The reader's audience from their caller context at `now`. */
export function noticeAudienceOf(access: CallerAccess, now: Date): NoticeAudience {
  const held = access.grants
    .filter(
      (grant) =>
        grant.status === 'approved' &&
        grant.revokedAt === null &&
        grant.validFrom <= now &&
        (grant.validTo === null || grant.validTo > now),
    )
    .map((grant) => `${grant.tenantId}|${grant.role.code}`);
  return { heldRoles: new Set(held) };
}

/**
 * The SQL condition that hides a notice whose message type needs a role
 * the reader no longer holds on the notice's tenant (owner decision
 * 2026-12-22, least privilege). Hidden, never deleted: the row stays for
 * its retention. `t` is notifications.templates, `tenant` the notice's
 * tenant column.
 */
function visibleTo(audience: NoticeAudience, tenant: ReturnType<typeof sql>) {
  const bound = Object.keys(IN_APP_AUDIENCES);
  const allowed = Object.entries(IN_APP_AUDIENCES).flatMap(([code, { role }]) =>
    [...audience.heldRoles]
      .filter((held) => held.endsWith(`|${role}`))
      .map((held) => `${code}|${held.slice(0, held.indexOf('|'))}`),
  );
  // Each list goes as one JSON parameter: Drizzle would spread a JavaScript
  // array into separate parameters, and an empty one into invalid SQL.
  return sql`(NOT (t.code = ANY (ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(bound)}::jsonb))))
              OR (t.code || '|' || ${tenant}::text) = ANY (
                   ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(allowed)}::jsonb))))`;
}

/**
 * What the person sees of their email: still trying (pending, sending or a
 * retryable failure), sent, failed for good (rejected), or switched off.
 */
export function personEmailStatus(status: string | null): EmailDeliveryStatus | null {
  switch (status) {
    case null:
      return null;
    case 'sent':
      return 'sent';
    case 'rejected':
      return 'failed';
    case 'skipped':
      return 'skipped';
    default:
      return 'pending';
  }
}

const NOTICE_COLUMNS = sql`n.id::text, n.tenant_id::text, t.code, t.topic, t.mandatory,
       v.version_no, v.locale, v.body_sha256, n.subject_type, n.subject_id::text,
       n.variables, n.created_at, n.read_at, d.status AS email_status`;

// The email status comes through the caller's own delivery rows only
// (policy deliveries_self_select); any other row stays invisible (null).
const NOTICE_FROM = sql`notifications.in_app_notices n
  JOIN notifications.in_app_template_versions v ON v.id = n.template_version_id
  JOIN notifications.templates t ON t.id = v.template_id
  LEFT JOIN notifications.deliveries d
    ON d.tenant_id = n.tenant_id AND d.id = n.email_delivery_id`;

function toNotice(
  record: NoticeRecord,
  templates: Readonly<Record<string, InAppTemplateContent>>,
): InAppNotification {
  const template = templates[templateKey(record.code, record.version_no, record.locale)];
  if (template === undefined || !inAppContentHash(template).equals(record.body_sha256)) {
    throw new NoticeTemplateMismatchError('notifications.in_app_template_mismatch');
  }
  const rendered = renderInApp(template, record.variables);
  return {
    id: record.id,
    tenantId: record.tenant_id,
    templateCode: record.code,
    topic: record.topic,
    mandatory: record.mandatory,
    title: rendered.title,
    text: rendered.text,
    subjectType: record.subject_type,
    subjectId: record.subject_id,
    createdAt: record.created_at.toISOString(),
    readAt: record.read_at === null ? null : record.read_at.toISOString(),
    emailStatus: personEmailStatus(record.email_status),
  };
}

/** Options of listOwnNotices(). */
export interface ListOwnNoticesOptions {
  readonly limit: number;
  /** The reader's current roles: notices of a role-bound type need the role. */
  readonly audience: NoticeAudience;
  /** Only notices older than this id (the previous page's last). */
  readonly beforeId?: string;
  readonly unreadOnly?: boolean;
  /** Tests pass fixture templates. */
  readonly templates?: Readonly<Record<string, InAppTemplateContent>>;
}

/** The caller's notices, newest first; `limit + 1` rows so the caller can page. */
export async function listOwnNotices(
  db: ContextDatabase,
  personId: string,
  options: ListOwnNoticesOptions,
): Promise<InAppNotification[]> {
  return withTransactionContext(db, selfScope(personId), async (tx) => {
    const result = await tx.execute<NoticeRecord>(
      sql`SELECT ${NOTICE_COLUMNS}
            FROM ${NOTICE_FROM}
           WHERE n.person_id = ${personId}::uuid
             AND ${visibleTo(options.audience, sql`n.tenant_id`)}
             ${options.beforeId === undefined ? sql`` : sql`AND n.id < ${options.beforeId}::uuid`}
             ${options.unreadOnly === true ? sql`AND n.read_at IS NULL` : sql``}
           ORDER BY n.id DESC
           LIMIT ${options.limit + 1}`,
    );
    return result.rows.map((row) => toNotice(row, options.templates ?? IN_APP_TEMPLATES));
  });
}

async function readOwnNoticeIn(
  tx: ContextTransaction,
  personId: string,
  noticeId: string,
  audience: NoticeAudience,
  templates: Readonly<Record<string, InAppTemplateContent>>,
): Promise<InAppNotification> {
  const result = await tx.execute<NoticeRecord>(
    sql`SELECT ${NOTICE_COLUMNS}
          FROM ${NOTICE_FROM}
         WHERE n.person_id = ${personId}::uuid AND n.id = ${noticeId}::uuid
           AND ${visibleTo(audience, sql`n.tenant_id`)}`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new NoticeNotFoundError('notifications.notice_not_found');
  return toNotice(row, templates);
}

async function unreadCountIn(
  tx: ContextTransaction,
  personId: string,
  audience: NoticeAudience,
): Promise<number> {
  const result = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM (
          SELECT 1 FROM notifications.in_app_notices n
            JOIN notifications.in_app_template_versions v ON v.id = n.template_version_id
            JOIN notifications.templates t ON t.id = v.template_id
           WHERE n.person_id = ${personId}::uuid AND n.read_at IS NULL
             AND ${visibleTo(audience, sql`n.tenant_id`)}
           LIMIT ${UNREAD_COUNT_CAP}) unread`,
  );
  return result.rows[0]?.n ?? 0;
}

/** The caller's unread notices, counted up to UNREAD_COUNT_CAP. */
export async function countOwnUnread(
  db: ContextDatabase,
  personId: string,
  audience: NoticeAudience,
): Promise<number> {
  return withTransactionContext(db, selfScope(personId), (tx) =>
    unreadCountIn(tx, personId, audience),
  );
}

/** What a mark-read route needs. */
export interface MarkReadInput {
  readonly personId: string;
  /** The reader's current roles: a hidden notice answers like a missing one. */
  readonly audience: NoticeAudience;
  readonly idempotency: IdempotencyRequest;
  readonly templates?: Readonly<Record<string, InAppTemplateContent>>;
}

/**
 * Marks one of the caller's notices read (once: a read notice keeps its
 * first read time) and returns it. A notice that is not the caller's is
 * NoticeNotFoundError, and nothing is stored under the key.
 */
export async function markOwnNoticeRead(
  db: ContextDatabase,
  noticeId: string,
  input: MarkReadInput,
): Promise<{ outcome: IdempotentOutcome<InAppNotification>; notice: InAppNotification }> {
  const templates = input.templates ?? IN_APP_TEMPLATES;
  const outcome = await executeIdempotent(
    db,
    selfScope(input.personId),
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.personId },
    async (tx) => {
      // Read first: a notice hidden from this reader answers 404 and stays unread.
      await readOwnNoticeIn(tx, input.personId, noticeId, input.audience, templates);
      await tx.execute(
        sql`UPDATE notifications.in_app_notices
               SET read_at = now(), row_version = row_version + 1, updated_at = now()
             WHERE person_id = ${input.personId}::uuid AND id = ${noticeId}::uuid
               AND read_at IS NULL`,
      );
      const notice = await readOwnNoticeIn(tx, input.personId, noticeId, input.audience, templates);
      return {
        result: { statusCode: 200, resourceType: NOTICE_RESOURCE, resourceId: notice.id },
        value: notice,
      };
    },
    { keySchema: 'notifications' },
  );
  if (!outcome.replayed) return { outcome, notice: outcome.value };
  // A replay is answered from the stored resource id (D13: no body stored).
  const notice = await withTransactionContext(db, selfScope(input.personId), (tx) =>
    readOwnNoticeIn(
      tx,
      input.personId,
      outcome.result.resourceId ?? noticeId,
      input.audience,
      templates,
    ),
  );
  return { outcome, notice };
}

/** Most notices one read-all call marks; the screen calls again for more. */
export const MARK_ALL_BATCH = 1000;

/**
 * Marks the caller's unread notices up to and including `upToId` read (at
 * most MARK_ALL_BATCH) and returns the unread count left; a notice newer
 * than the screen saw stays unread.
 */
export async function markAllOwnNoticesRead(
  db: ContextDatabase,
  request: MarkAllReadRequest,
  input: Omit<MarkReadInput, 'templates'>,
): Promise<{ outcome: IdempotentOutcome<number>; unreadCount: number }> {
  const outcome = await executeIdempotent(
    db,
    selfScope(input.personId),
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.personId },
    async (tx) => {
      await tx.execute(
        sql`UPDATE notifications.in_app_notices
               SET read_at = now(), row_version = row_version + 1, updated_at = now()
             WHERE person_id = ${input.personId}::uuid
               AND (tenant_id, id) IN (
                     SELECT u.tenant_id, u.id FROM notifications.in_app_notices u
                       JOIN notifications.in_app_template_versions v ON v.id = u.template_version_id
                       JOIN notifications.templates t ON t.id = v.template_id
                      WHERE u.person_id = ${input.personId}::uuid AND u.read_at IS NULL
                        AND ${visibleTo(input.audience, sql`u.tenant_id`)}
                        AND u.id <= ${request.upToId}::uuid
                      ORDER BY u.id
                      LIMIT ${MARK_ALL_BATCH})`,
      );
      return {
        result: { statusCode: 200, resourceType: null, resourceId: null },
        value: await unreadCountIn(tx, input.personId, input.audience),
      };
    },
    { keySchema: 'notifications' },
  );
  if (!outcome.replayed) return { outcome, unreadCount: outcome.value };
  return { outcome, unreadCount: await countOwnUnread(db, input.personId, input.audience) };
}
