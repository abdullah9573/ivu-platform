'use client';

import type { InAppNotification, NotificationPreferences } from '@ivu/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Checkbox, EmptyState, StatusChip } from '@/design-system';
import { PageHead } from '@/layouts/Screen';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { OWN_KEY } from '@/lib/useApi';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

/** Topic names, by the API's topic codes (task 59); a mandatory topic adds "(required)". */
const TOPIC_LABEL: Record<string, string> = {
  academic_record: 'Your academic record',
  account_security: 'Account and security',
  admissions: 'Admissions',
  franchise: 'Your centre',
  payments: 'Fees and payments',
  safeguarding: 'Safeguarding',
};

const EMAIL_STATUS: Record<string, string> = {
  pending: 'Email queued',
  sent: 'Email sent',
  failed: 'Email could not be delivered',
  skipped: 'Email off',
};

/** In-app notifications and preferences (Milestone 1 tasks 59 and 63; `@ivu/contracts`). */
export function NotificationsPage() {
  const client = useQueryClient();
  const keyFor = useIdempotencyKey();
  const noticesQ = useQuery({
    queryKey: ['me', 'notifications'],
    queryFn: () => api.inAppNotifications(),
  });
  const prefsQ = useQuery({
    queryKey: ['me', 'notification-preferences'],
    queryFn: () => api.notificationPreferences(),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      await client.invalidateQueries({ queryKey: ['me'] });
      // The unread badge on the top bar is an own read of its own.
      await client.invalidateQueries({ queryKey: [OWN_KEY] });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save your change.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead title="Notifications" meta="Messages about your account, classes and fees." />
      {error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {error}
          </Banner>
        </div>
      ) : null}
      <QueryState q={noticesQ}>
        {(page) => (
          <NoticeList
            list={page.items}
            busy={busy}
            onMarkOne={(id) =>
              void run(() => api.markNotificationRead(id, keyFor(['read-one', id])))
            }
            onMarkAll={(id) =>
              void run(() => api.markAllNotificationsRead({ upToId: id }, keyFor(['read-all', id])))
            }
          />
        )}
      </QueryState>
      <QueryState q={prefsQ}>
        {(prefs) => (
          <PreferencesSection
            prefs={prefs}
            busy={busy}
            onToggle={(topic, channel, enabled) =>
              void run(() =>
                api.updateNotificationPreferences(
                  { changes: [{ topic, channel, enabled }] },
                  keyFor(['pref', topic, channel, enabled]),
                ),
              )
            }
          />
        )}
      </QueryState>
    </>
  );
}

function NoticeList({
  list,
  busy,
  onMarkOne,
  onMarkAll,
}: {
  list: InAppNotification[];
  busy: boolean;
  onMarkOne: (id: string) => void;
  onMarkAll: (id: string) => void;
}) {
  if (list.length === 0)
    return <EmptyState title="You are up to date" text="New messages appear here." />;
  const newest = list[0];
  const hasUnread = list.some((n) => n.readAt === null);
  return (
    <section className="app-group">
      {newest && hasUnread ? (
        <div>
          <Button disabled={busy} onClick={() => onMarkAll(newest.id)}>
            Mark all as read
          </Button>
        </div>
      ) : null}
      {list.map((n) => (
        <div className="lesson-row" key={n.id}>
          <div>
            <strong>{n.title}</strong>{' '}
            {n.readAt === null ? <StatusChip tone="info">New</StatusChip> : null}
            <br />
            {n.text}
            <br />
            <span className="muted">
              {formatDateTime(n.createdAt)}
              {n.emailStatus ? ` · ${EMAIL_STATUS[n.emailStatus] ?? n.emailStatus}` : ''}
            </span>
          </div>
          {n.readAt === null ? (
            <Button disabled={busy} onClick={() => onMarkOne(n.id)}>
              Mark read
            </Button>
          ) : null}
        </div>
      ))}
    </section>
  );
}

function PreferencesSection({
  prefs,
  busy,
  onToggle,
}: {
  prefs: NotificationPreferences;
  busy: boolean;
  onToggle: (topic: string, channel: 'email' | 'in_app', enabled: boolean) => void;
}) {
  return (
    <section className="app-group" aria-label="Preferences">
      <h2>How we contact you</h2>
      <p className="muted">Messages marked required are always sent and cannot be switched off.</p>
      {prefs.topics.map((t) => (
        <fieldset className="ivu-radio" key={t.topic} disabled={t.mandatory || busy}>
          <legend>
            {TOPIC_LABEL[t.topic] ?? t.topic.replaceAll('_', ' ')}
            {t.mandatory ? ' (required)' : ''}
          </legend>
          <div className="row">
            <Checkbox
              label="Email"
              checked={t.channels.email}
              onChange={(v) => onToggle(t.topic, 'email', v)}
            />
            <Checkbox
              label="In the portal"
              checked={t.channels.in_app}
              onChange={(v) => onToggle(t.topic, 'in_app', v)}
            />
          </div>
        </fieldset>
      ))}
    </section>
  );
}
