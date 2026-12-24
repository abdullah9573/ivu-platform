'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Banner, Button, Checkbox, EmptyState, StatusChip } from '@/design-system';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useIdempotencyKey } from '@/lib/useIdempotencyKey';

const TOPIC_LABEL: Record<string, string> = {
  account_security: 'Account and security (required)',
  classes_and_exams: 'Classes and exams',
  fees_and_payments: 'Fees and payments',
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

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['me', 'notifications'] }),
      client.invalidateQueries({ queryKey: ['me', 'notification-preferences'] }),
    ]);

  const markOne = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.markNotificationRead(id, keyFor(['read-one', id]));
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not update notice.');
    } finally {
      setBusy(false);
    }
  };

  const markAll = async (upToId: string) => {
    setBusy(true);
    setError('');
    try {
      await api.markAllNotificationsRead({ upToId }, keyFor(['read-all', upToId]));
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not mark all read.');
    } finally {
      setBusy(false);
    }
  };

  const togglePref = async (topic: string, channel: 'email' | 'in_app', enabled: boolean) => {
    setBusy(true);
    setError('');
    try {
      await api.updateNotificationPreferences(
        { changes: [{ topic, channel, enabled }] },
        keyFor(['pref', topic, channel, enabled]),
      );
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save preference.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>Notifications</h1>
      {error ? (
        <div role="alert">
          <Banner tone="danger" title="This was not saved.">
            {error}
          </Banner>
        </div>
      ) : null}
      <QueryState q={noticesQ}>
        {(page) => {
          const list = page.items;
          const newest = list[0];
          const hasUnread = list.some((n) => n.readAt === null);
          return list.length === 0 ? (
            <EmptyState title="You are up to date" text="New messages appear here." />
          ) : (
            <section className="app-group">
              {newest && hasUnread ? (
                <div>
                  <Button disabled={busy} onClick={() => void markAll(newest.id)}>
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
                      {n.emailStatus ? ` · Email ${n.emailStatus}` : ''}
                    </span>
                  </div>
                  {n.readAt === null ? (
                    <Button disabled={busy} onClick={() => void markOne(n.id)}>
                      Mark read
                    </Button>
                  ) : null}
                </div>
              ))}
            </section>
          );
        }}
      </QueryState>

      <section className="app-group" aria-label="Preferences">
        <h2>How we contact you</h2>
        <p className="muted">
          Important security and account messages are always sent and cannot be switched off.
        </p>
        <QueryState q={prefsQ}>
          {(prefs) => (
            <>
              {prefs.topics.map((t) => (
                <fieldset className="ivu-radio" key={t.topic}>
                  <legend style={{ fontSize: '1rem' }}>
                    {TOPIC_LABEL[t.topic] ?? t.topic.replaceAll('_', ' ')}
                  </legend>
                  <div className="row" style={{ gap: 'var(--space-6)' }}>
                    <Checkbox
                      label="Email"
                      checked={t.channels.email}
                      onChange={(v) => {
                        if (!t.mandatory && !busy) void togglePref(t.topic, 'email', v);
                      }}
                    />
                    <Checkbox
                      label="In the portal"
                      checked={t.channels.in_app}
                      onChange={(v) => {
                        if (!t.mandatory && !busy) void togglePref(t.topic, 'in_app', v);
                      }}
                    />
                  </div>
                </fieldset>
              ))}
            </>
          )}
        </QueryState>
      </section>
    </>
  );
}
