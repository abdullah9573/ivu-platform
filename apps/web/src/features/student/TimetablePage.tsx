'use client';

import { useState } from 'react';
import { StatusChip, Tabs } from '@/design-system';
import { formatDay, formatTime, viewerTimeZone } from '@/lib/format';
import { safeHref } from '@/lib/safeHref';
import { MonthView } from './MonthView';
import { QueryState } from '@/lib/QueryState';
import { useEvents } from '@/lib/useApi';
import type { CalEvent } from '@/mocks/fixtures';

/**
 * Classes, deadlines and exams in the reader's time zone, grouped under short days ("Thu 18 Dec")
 * with the zone named once above the list.
 */
export function TimetablePage() {
  const q = useEvents();
  const [view, setView] = useState('list');
  const zone = viewerTimeZone();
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
            (acc[formatDay(e.at)] ??= []).push(e);
            return acc;
          }, {});
          return Object.entries(byDay).map(([d, list]) => (
            <section className="app-group" key={d} aria-label={d}>
              <h2>{d}</h2>
              <ul className="schedule">
                {list.map((e) => (
                  <li key={e.id}>
                    <time dateTime={e.at}>{formatTime(e.at)}</time>
                    <span>
                      <a href={safeHref(e.href)}>{e.title}</a>{' '}
                      {/* The kind is a word, not a status: neutral, never red for an exam
                          (Design README, Colour: status colours only for status). */}
                      <StatusChip tone="neutral">{e.kind}</StatusChip>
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
