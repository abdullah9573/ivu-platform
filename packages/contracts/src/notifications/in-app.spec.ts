import {
  InAppNotificationSchema,
  ListNotificationsQuerySchema,
  MarkAllReadRequestSchema,
  NotificationPreferencesSchema,
  UpdateNotificationPreferencesRequestSchema,
} from '../index.js';

// The in-app notification contracts (Milestone 1 task 59; CMS-AWARD-05).

const ID = '019b2a00-0000-7000-8000-0000000000a1';
const NOTICE = {
  id: ID,
  tenantId: '019b2a00-0000-7000-8000-0000000000b1',
  templateCode: 'identity.role_granted',
  topic: 'account_security',
  mandatory: true,
  title: 'A role was added to your account',
  text: 'The role "Franchise administrator" was added to your IVU account.',
  subjectType: 'core.role_grant',
  subjectId: '019b2a00-0000-7000-8000-0000000000c1',
  createdAt: '2026-12-22T10:00:00.000Z',
  readAt: null,
  emailStatus: 'sent',
};

describe('in-app notification contracts (M1-59)', () => {
  it('accepts a notice with its email status', () => {
    expect(InAppNotificationSchema.safeParse(NOTICE).success).toBe(true);
    expect(InAppNotificationSchema.safeParse({ ...NOTICE, emailStatus: null }).success).toBe(true);
  });

  it('refuses an extra field, so nothing more can leak into a notice', () => {
    expect(InAppNotificationSchema.safeParse({ ...NOTICE, email: 'a@example.com' }).success).toBe(
      false,
    );
    expect(InAppNotificationSchema.safeParse({ ...NOTICE, emailStatus: 'sending' }).success).toBe(
      false,
    );
  });

  it('pages with a capped limit and an optional unread filter', () => {
    expect(ListNotificationsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(ListNotificationsQuerySchema.parse({ unread: 'true', limit: '10' })).toEqual({
      unread: 'true',
      limit: 10,
    });
    expect(ListNotificationsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(ListNotificationsQuerySchema.safeParse({ offset: '5' }).success).toBe(false);
  });

  it('marks all read only up to the newest notice the screen saw', () => {
    expect(MarkAllReadRequestSchema.safeParse({ upToId: ID }).success).toBe(true);
    expect(MarkAllReadRequestSchema.safeParse({}).success).toBe(false);
  });

  it('offers email and in-app only: SMS is optional and not offered yet (CMS-AWARD-05)', () => {
    const change = { topic: 'news', channel: 'in_app', enabled: false };
    expect(
      UpdateNotificationPreferencesRequestSchema.safeParse({ changes: [change] }).success,
    ).toBe(true);
    expect(
      UpdateNotificationPreferencesRequestSchema.safeParse({
        changes: [{ ...change, channel: 'sms' }],
      }).success,
    ).toBe(false);
  });

  it('refuses an empty change list and the same topic and channel twice', () => {
    const change = { topic: 'news', channel: 'email', enabled: false };
    expect(UpdateNotificationPreferencesRequestSchema.safeParse({ changes: [] }).success).toBe(
      false,
    );
    expect(
      UpdateNotificationPreferencesRequestSchema.safeParse({ changes: [change, change] }).success,
    ).toBe(false);
  });

  it('describes each topic with both channels', () => {
    expect(
      NotificationPreferencesSchema.safeParse({
        topics: [
          { topic: 'account_security', mandatory: true, channels: { email: true, in_app: true } },
        ],
      }).success,
    ).toBe(true);
  });
});
