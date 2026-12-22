'use client';

import { useState } from 'react';
import { Button } from '@/design-system';
import { safeHref } from '@/lib/safeHref';
import type { CalEvent } from '@/mocks/fixtures';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** A month grid in the person's own time zone. Starts at the month of the next event. */
export function MonthView({ events }: { events: CalEvent[] }) {
  const first = events[0] ? new Date(events[0].at) : new Date();
  const [month, setMonth] = useState(() => new Date(first.getFullYear(), first.getMonth(), 1));

  const move = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1));
  const title = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' }).format(month);
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const blanks = (month.getDay() + 6) % 7;
  const cells = [
    ...Array.from({ length: blanks }, () => 0),
    ...Array.from({ length: days }, (_, i) => i + 1),
  ];
  while (cells.length % 7) cells.push(0);
  const weeks = Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
  const on = (day: number) => {
    const wanted = key(new Date(month.getFullYear(), month.getMonth(), day));
    return events.filter((e) => key(new Date(e.at)) === wanted);
  };
  const any = events.some((e) => {
    const d = new Date(e.at);
    return d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth();
  });

  return (
    <section className="app-group">
      <div className="row">
        <Button onClick={() => move(-1)}>Previous month</Button>
        <h2 aria-live="polite">{title}</h2>
        <Button onClick={() => move(1)}>Next month</Button>
      </div>
      {any ? null : <p className="muted">Nothing is planned this month.</p>}
      {/* Focusable because it scrolls sideways on a phone (WCAG 2.1.1, task 38). */}
      <div className="ivu-table-wrap" tabIndex={0} role="region" aria-label={title}>
        <table className="month" aria-label={title}>
          <thead>
            <tr>
              {WEEKDAYS.map((d) => (
                <th key={d} scope="col">
                  {d}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, w) => (
              <tr key={w}>
                {week.map((day, i) => (
                  <td key={i}>
                    {day ? (
                      <>
                        <span className="month-day">{day}</span>
                        {on(day).map((e) => (
                          <a key={e.id} href={safeHref(e.href)} className="month-event">
                            {e.kind}: {e.title}
                          </a>
                        ))}
                      </>
                    ) : null}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
