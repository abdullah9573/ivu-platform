import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// In-app notifications (Milestone 1 task 59; CMS-AWARD-05; data model 2.15).
// Every route is the signed-in person's own (self rules
// `notifications.self.read` and `notifications.self.manage`): a person reads
// and changes only their own notices and preferences, from every tenant that
// wrote to them.
//
// - GET  /v1/me/notifications                       list (newest first, keyset pages)
// - GET  /v1/me/notifications/unread-count          the top bar's number
// - POST /v1/me/notifications/{notificationId}/read mark one notice read
// - POST /v1/me/notifications/read-all              mark every notice up to one id read
// - GET  /v1/me/notification-preferences            topics and channels
// - PUT  /v1/me/notification-preferences            switch topics on or off per channel
//
// A notice holds no personal data and never sensitive content (safeguarding
// details, grades before release): its title and text come from a reviewed
// template filled with IDs, codes and catalog names only; the screen follows
// `subjectType` and `subjectId` to the page that shows the details under its
// own permission.

/** A notification channel a person can switch per topic. SMS is optional (CMS-AWARD-05) and not offered yet. */
export const NotificationChannelSchema = z.enum(['email', 'in_app']);

/** A preference topic: a short lower-case code, for example `account_security`. */
export const NotificationTopicSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * What the person sees of the email sent for the same notice:
 * `pending` (queued or being retried), `sent` (the provider accepted it),
 * `failed` (it could not be delivered), `skipped` (the person switched the
 * topic off for email).
 */
export const EmailDeliveryStatusSchema = z.enum(['pending', 'sent', 'failed', 'skipped']);

/** One in-app notice. */
export const InAppNotificationSchema = z.strictObject({
  id: z.uuid(),
  /** The tenant (HQ, franchise or centre) the notice came from. */
  tenantId: z.uuid(),
  /** The message type, for example `identity.role_granted`. */
  templateCode: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/),
  topic: NotificationTopicSchema,
  /** True for security and account notices, which preferences never switch off. */
  mandatory: z.boolean(),
  title: z.string().min(1).max(300),
  text: z.string().min(1).max(4000),
  /** What the notice is about (IDs only); the screen links to its page. */
  subjectType: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/),
  subjectId: z.uuid(),
  createdAt: z.iso.datetime(),
  /** When the person marked it read; null while unread. */
  readAt: z.iso.datetime().nullable(),
  /** The email for the same notice, or null when none was planned or it is not the person's to see. */
  emailStatus: EmailDeliveryStatusSchema.nullable(),
});

/** Query of GET /v1/me/notifications. */
export const ListNotificationsQuerySchema = PageQuerySchema.extend({
  /** Only unread notices when `true`. */
  unread: z.enum(['true', 'false']).optional(),
});

/** Response of GET /v1/me/notifications: newest first. */
export const InAppNotificationPageSchema = pageSchema(InAppNotificationSchema);

/** Path of POST /v1/me/notifications/{notificationId}/read. */
export const NotificationIdParamsSchema = z.strictObject({
  notificationId: z.uuid(),
});

/**
 * Body of POST /v1/me/notifications/read-all: every own notice with an id up
 * to and including `upToId` (the newest one the screen showed) is marked
 * read, so a notice that arrived after the screen loaded stays unread.
 */
export const MarkAllReadRequestSchema = z.strictObject({
  upToId: z.uuid(),
});

/** Response of GET .../unread-count and POST .../read-all. Counts stop at 1000. */
export const UnreadCountSchema = z.strictObject({
  unreadCount: z.number().int().min(0).max(1000),
});

/** One topic and its channels. */
export const NotificationTopicPreferenceSchema = z.strictObject({
  topic: NotificationTopicSchema,
  /** True when every message of the topic is mandatory: it cannot be switched off. */
  mandatory: z.boolean(),
  /** Per channel: true unless the person switched it off. */
  channels: z.strictObject({ email: z.boolean(), in_app: z.boolean() }),
});

/** Response of GET and PUT /v1/me/notification-preferences. */
export const NotificationPreferencesSchema = z.strictObject({
  topics: z.array(NotificationTopicPreferenceSchema).max(100),
});

/** One change in PUT /v1/me/notification-preferences. */
export const NotificationPreferenceChangeSchema = z.strictObject({
  topic: NotificationTopicSchema,
  channel: NotificationChannelSchema,
  enabled: z.boolean(),
});

/**
 * Body of PUT /v1/me/notification-preferences: the changes to make; any
 * topic or channel not named keeps its setting. A topic the person may not
 * switch off (mandatory) or does not exist is refused with 422.
 */
export const UpdateNotificationPreferencesRequestSchema = z.strictObject({
  changes: z
    .array(NotificationPreferenceChangeSchema)
    .min(1)
    .max(50)
    .refine(
      (changes) => new Set(changes.map((c) => `${c.topic}/${c.channel}`)).size === changes.length,
      { message: 'each topic and channel at most once' },
    ),
});

/** A notification channel. */
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;
/** The person-facing status of an email delivery. */
export type EmailDeliveryStatus = z.infer<typeof EmailDeliveryStatusSchema>;
/** One in-app notice. */
export type InAppNotification = z.infer<typeof InAppNotificationSchema>;
/** Query of GET /v1/me/notifications. */
export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuerySchema>;
/** One page of in-app notices. */
export type InAppNotificationPage = z.infer<typeof InAppNotificationPageSchema>;
/** Body of POST /v1/me/notifications/read-all. */
export type MarkAllReadRequest = z.infer<typeof MarkAllReadRequestSchema>;
/** The unread number. */
export type UnreadCount = z.infer<typeof UnreadCountSchema>;
/** One topic and its channels. */
export type NotificationTopicPreference = z.infer<typeof NotificationTopicPreferenceSchema>;
/** A person's notification preferences. */
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;
/** Body of PUT /v1/me/notification-preferences. */
export type UpdateNotificationPreferencesRequest = z.infer<
  typeof UpdateNotificationPreferencesRequestSchema
>;
