'use client';

import { useState } from 'react';
import { StatusChip, Tabs } from '@/design-system';
import { safeHref } from '@/lib/safeHref';
import { MonthView } from './MonthView';
import { QueryState } from '@/lib/QueryState';
import { useEvents } from '@/lib/useApi';
import type { CalEvent } from '@/mocks/fixtures';

const TONE = { Class: 'info', Due: 'warning', Exam: 'danger' } as const;
const day = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).format(
    new Date(iso),
  );
const time = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(
    new Date(iso),
  );

/** Classes, deadlines and exams in the reader's time zone. */
export function TimetablePage() {
  const q = useEvents();
  const [view, setView] = useState('list');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      <h1>Timetable</h1>
      <p className="muted">
        All times are in your time zone ({zone}). They change by themselves when clocks change.
      </p>
      <Tabs
        label="View"
        tabs={[
          { id: 'list', label: 'List' },
          { id: 'month', label: 'Month' },
        ]}
        current={view}
        onChange={setView}
      />
      <QueryState q={q}>
        {(events) => {
          if (view === 'month') return <MonthView events={events} />;
          const byDay = events.reduce<Record<string, CalEvent[]>>((acc, e) => {
            (acc[day(e.at)] ??= []).push(e);
            return acc;
          }, {});
          return Object.entries(byDay).map(([d, list]) => (
            <section className="app-group" key={d} aria-label={d}>
              <h2>{d}</h2>
              <ul className="schedule">
                {list.map((e) => (
                  <li key={e.id}>
                    <time>{time(e.at)}</time>
                    <span>
                      <a href={safeHref(e.href)}>{e.title}</a>{' '}
                      <StatusChip tone={TONE[e.kind]} dot>
                        {e.kind}
                      </StatusChip>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ));
        }}
      </QueryState>
    </>
  );
}
