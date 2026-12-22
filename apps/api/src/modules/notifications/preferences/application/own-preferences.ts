import { sql } from 'drizzle-orm';
import type { NotificationPreferences, UpdateNotificationPreferencesRequest } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  executeIdempotent,
  withTransactionContext,
  type ContextDatabase,
  type ContextTransaction,
  type IdempotencyRequest,
  type IdempotentOutcome,
} from '../../../../platform/index.js';
import { selfScope } from '../../in-app/application/own-notices.js';

// The person's own notification preferences (Milestone 1 task 59;
// CMS-AWARD-05 "preferences"; data model 2.15). One preference topic covers
// both channels of a message type (email and in-app), and each channel is
// switched on its own. A topic whose every message type is mandatory
// (security and account notices) cannot be switched off. SMS is optional in
// the SRS and not offered (no pilot country needs it yet). Rows are
// self-scoped by row-level security; the write is idempotent (SRS §19), its
// key in notifications.idempotency_keys (self scope, D9).

/** The channels a person may switch. */
const CHANNELS = ['email', 'in_app'] as const;

/** Why a change is refused (422). */
export type PreferenceErrorCode = 'notifications.topic_unknown' | 'notifications.topic_mandatory';

/** A change the rules refuse; nothing is written. */
export class PreferenceError extends Error {
  override readonly name = 'PreferenceError';

  constructor(readonly code: PreferenceErrorCode) {
    super(code);
  }
}

async function topicsIn(
  tx: ContextTransaction,
): Promise<Map<string, { readonly mandatory: boolean }>> {
  // bool_and: a topic is mandatory only when every message type in it is.
  const result = await tx.execute<{ topic: string; mandatory: boolean }>(
    sql`SELECT t.topic, bool_and(t.mandatory) AS mandatory
          FROM notifications.templates t
         GROUP BY t.topic
         ORDER BY t.topic`,
  );
  return new Map(result.rows.map((row) => [row.topic, { mandatory: row.mandatory }]));
}

async function preferencesIn(
  tx: ContextTransaction,
  personId: string,
): Promise<NotificationPreferences> {
  const topics = await topicsIn(tx);
  const stored = await tx.execute<{ channel: string; topic: string; enabled: boolean }>(
    sql`SELECT p.channel, p.topic, p.enabled FROM notifications.preferences p
         WHERE p.person_id = ${personId}::uuid`,
  );
  const off = new Set(
    stored.rows.filter((row) => !row.enabled).map((row) => `${row.topic}/${row.channel}`),
  );
  return {
    topics: [...topics].map(([topic, { mandatory }]) => ({
      topic,
      mandatory,
      // A mandatory topic is always on, whatever an old row says.
      channels: {
        email: mandatory || !off.has(`${topic}/email`),
        in_app: mandatory || !off.has(`${topic}/in_app`),
      },
    })),
  };
}

/** The caller's preferences: every topic, each channel on unless switched off. */
export async function readOwnPreferences(
  db: ContextDatabase,
  personId: string,
): Promise<NotificationPreferences> {
  return withTransactionContext(db, selfScope(personId), (tx) => preferencesIn(tx, personId));
}

/**
 * Applies the caller's changes in one transaction and returns the new
 * preferences. An unknown or mandatory topic refuses the whole request.
 */
export async function updateOwnPreferences(
  db: ContextDatabase,
  request: UpdateNotificationPreferencesRequest,
  input: { readonly personId: string; readonly idempotency: IdempotencyRequest },
): Promise<{
  outcome: IdempotentOutcome<NotificationPreferences>;
  preferences: NotificationPreferences;
}> {
  const outcome = await executeIdempotent(
    db,
    selfScope(input.personId),
    { ...input.idempotency, tenantId: HQ_TENANT_ID, principalId: input.personId },
    async (tx) => {
      const topics = await topicsIn(tx);
      for (const change of request.changes) {
        const topic = topics.get(change.topic);
        if (topic === undefined) throw new PreferenceError('notifications.topic_unknown');
        if (topic.mandatory && !change.enabled) {
          throw new PreferenceError('notifications.topic_mandatory');
        }
        if (!CHANNELS.includes(change.channel)) {
          throw new PreferenceError('notifications.topic_unknown');
        }
      }
      for (const change of request.changes) {
        await tx.execute(
          sql`INSERT INTO notifications.preferences AS p (person_id, channel, topic, enabled)
              VALUES (${input.personId}::uuid, ${change.channel}, ${change.topic},
                      ${change.enabled})
              ON CONFLICT (person_id, channel, topic) DO UPDATE
                 SET enabled = EXCLUDED.enabled, row_version = p.row_version + 1,
                     updated_at = now()
               WHERE p.enabled IS DISTINCT FROM EXCLUDED.enabled`,
        );
      }
      return {
        result: { statusCode: 200, resourceType: null, resourceId: null },
        value: await preferencesIn(tx, input.personId),
      };
    },
    { keySchema: 'notifications' },
  );
  if (!outcome.replayed) return { outcome, preferences: outcome.value };
  return { outcome, preferences: await readOwnPreferences(db, input.personId) };
}
