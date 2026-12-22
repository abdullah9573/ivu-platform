import { sql } from 'drizzle-orm';
import type { ContextTransaction } from '../../../../platform/index.js';
import { templateKey } from '../../templates/domain/email-templates.js';
import {
  IN_APP_TEMPLATES,
  inAppContentHash,
  pickInAppVariables,
  type InAppTemplateContent,
} from '../../templates/domain/in-app-templates.js';

// Planning an in-app notice in the worker (Milestone 1 task 59;
// CMS-AWARD-05; data model 2.15; database design D3, D9). It runs in the
// email job's planning transaction, scoped to the job's tenant, and touches
// the notifications schema only. Exactly once: the notice claims its own key
// in notifications.delivery_keys, so a redelivered event, a retry or a second
// job finds the key and adds nothing. Preferences apply as for email, per
// channel: a person who switched the topic off for `in_app` gets no notice,
// unless the message type is mandatory.

/** What a notice is planned for. */
export interface PlannedNoticeInput {
  readonly tenantId: string;
  readonly personId: string;
  readonly templateCode: string;
  readonly locale: string;
  readonly subjectType: string;
  readonly subjectId: string;
  /** The source's values; only the template's declared, typed ones are stored. */
  readonly variables: Readonly<Record<string, string>>;
  /** The email delivery planned for the same event and person. */
  readonly emailDeliveryId: string | null;
}

/** What planning did. */
export type NoticePlanOutcome =
  | { readonly outcome: 'created'; readonly noticeId: string }
  | { readonly outcome: 'already-planned' }
  | { readonly outcome: 'switched-off' };

/** Thrown when no reviewed in-app version exists for the message type; never retried. */
export class InAppTemplateNotFoundError extends Error {
  override readonly name = 'InAppTemplateNotFoundError';
}

/** The exactly-once key of a notice (IDs and codes only; delivery_keys CHECK). */
export function noticeKey(
  input: Pick<PlannedNoticeInput, 'templateCode' | 'subjectType' | 'subjectId' | 'personId'>,
): string {
  return `in_app:${input.templateCode}:${input.subjectType}:${input.subjectId}:${input.personId}`;
}

/** Plans one notice exactly once per key (see the file comment). */
export async function planInAppNotice(
  tx: ContextTransaction,
  input: PlannedNoticeInput,
  templates: Readonly<Record<string, InAppTemplateContent>> = IN_APP_TEMPLATES,
): Promise<NoticePlanOutcome> {
  const claimed = await tx.execute<{ delivery_id: string }>(
    sql`INSERT INTO notifications.delivery_keys (tenant_id, idempotency_key, delivery_id)
        VALUES (${input.tenantId}::uuid, ${noticeKey(input)}, app.uuidv7())
        ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
        RETURNING delivery_id::text`,
  );
  const noticeId = claimed.rows[0]?.delivery_id;
  if (noticeId === undefined) return { outcome: 'already-planned' };

  const found = await tx.execute<{
    version_id: string;
    version_no: number;
    body_sha256: Buffer;
    topic: string;
    mandatory: boolean;
  }>(
    sql`SELECT v.id::text AS version_id, v.version_no, v.body_sha256, t.topic, t.mandatory
          FROM notifications.templates t
          JOIN notifications.in_app_template_versions v ON v.template_id = t.id
         WHERE t.code = ${input.templateCode} AND v.locale = ${input.locale}
           AND v.status = 'active'`,
  );
  const version = found.rows[0];
  const template =
    version === undefined
      ? undefined
      : templates[templateKey(input.templateCode, version.version_no, input.locale)];
  // The active version must be exactly the reviewed content in code.
  if (
    version === undefined ||
    template === undefined ||
    !inAppContentHash(template).equals(version.body_sha256)
  ) {
    throw new InAppTemplateNotFoundError('notifications.in_app_template_not_found');
  }
  // Checked before anything is stored: only typed, non-personal values.
  const variables = pickInAppVariables(template, input.variables);

  if (!version.mandatory) {
    const preference = await tx.execute<{ enabled: boolean }>(
      sql`SELECT p.enabled FROM notifications.preferences p
           WHERE p.person_id = ${input.personId}::uuid AND p.channel = 'in_app'
             AND p.topic = ${version.topic}`,
    );
    // The key stays claimed: switching the topic on later never brings back
    // an old notice (as for email).
    if (preference.rows[0]?.enabled === false) return { outcome: 'switched-off' };
  }

  await tx.execute(
    sql`INSERT INTO notifications.in_app_notices (tenant_id, id, person_id, template_version_id,
                                                  subject_type, subject_id, variables,
                                                  email_delivery_id)
        VALUES (${input.tenantId}::uuid, ${noticeId}::uuid, ${input.personId}::uuid,
                ${version.version_id}::uuid, ${input.subjectType}, ${input.subjectId}::uuid,
                ${JSON.stringify(variables)}::jsonb, ${input.emailDeliveryId}::uuid)`,
  );
  return { outcome: 'created', noticeId };
}
