'use client';

import { useEffect, useState } from 'react';
import { useViewer } from '@/features/auth/useViewer';
import { Button, Checkbox, EmptyState, StatusChip } from '@/design-system';
import { safeHref } from '@/lib/safeHref';
import { formatDateTime } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useNotifications } from '@/lib/useApi';

const TOPICS = ['Classes and exams', 'Grades', 'Fees and payments'];
const CHANNELS = ['Email', 'In the portal', 'Text message'];

/** The person's notifications. */
export function NotificationsPage() {
  const q = useNotifications();
  const [read, setRead] = useState<string[]>([]);
  const [prefs, setPrefs] = useState<Record<string, boolean>>({});
  const { personId } = useViewer();
  const PREFS = `ivu-prefs-${personId}`;
  useEffect(() => {
    try {
      setPrefs(JSON.parse(window.localStorage.getItem(PREFS) ?? '{}'));
    } catch {
      /* none saved */
    }
  }, [PREFS]);
  const setPref = (k: string, v: boolean) => {
    const n = { ...prefs, [k]: v };
    setPrefs(n);
    window.localStorage.setItem(PREFS, JSON.stringify(n));
  };
  return (
    <>
      <h1>Notifications</h1>
      <QueryState q={q}>
        {(list) =>
          list.length === 0 ? (
            <EmptyState title="You are up to date" text="New messages appear here." />
          ) : (
            <section className="app-group">
              <div>
                <Button onClick={() => setRead(list.map((n) => n.id))}>Mark all as read</Button>
              </div>
              {list.map((n) => (
                <div className="lesson-row" key={n.id}>
                  <div>
                    <strong>
                      <a href={safeHref(n.href)}>{n.title}</a>
                    </strong>{' '}
                    {n.unread && !read.includes(n.id) ? (
                      <StatusChip tone="info" dot>
                        New
                      </StatusChip>
                    ) : null}
                    <br />
                    {n.text}
                    <br />
                    <span className="muted">{formatDateTime(n.at)}</span>
                  </div>
                </div>
              ))}
            </section>
          )
        }
      </QueryState>
      <section className="app-group" aria-label="Preferences">
        <h2>How we contact you</h2>
        <p className="muted">
          Important messages about your fees and exams are always sent in the portal.
        </p>
        {TOPICS.map((t) => (
          <fieldset className="ds-radio" key={t}>
            <legend style={{ fontSize: '1rem' }}>{t}</legend>
            <div className="row" style={{ gap: 'var(--space-6)' }}>
              {CHANNELS.map((c) => (
                <Checkbox
                  key={c}
                  label={c}
                  checked={prefs[`${t}-${c}`] ?? c !== 'Text message'}
                  onChange={(v) => setPref(`${t}-${c}`, v)}
                />
              ))}
            </div>
          </fieldset>
        ))}
      </section>
    </>
  );
}
