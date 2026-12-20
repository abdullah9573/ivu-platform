import type { ReactNode } from 'react';

/** One dated event of a timeline. */
export interface TimelineEvent {
  id: string;
  title: string;
  when?: string;
  detail?: ReactNode;
  state?: 'done' | 'now' | 'next';
}

/** A vertical list of what happened and what comes next. The current step is marked for screen readers. */
export function Timeline({ events, label }: { events: TimelineEvent[]; label: string }) {
  return (
    <ol className="ivu-timeline" aria-label={label}>
      {events.map((e) => (
        <li
          key={e.id}
          data-state={e.state ?? 'done'}
          aria-current={e.state === 'now' ? 'step' : undefined}
        >
          <strong>{e.title}</strong>
          {e.when ? <span className="muted"> {e.when}</span> : null}
          {e.detail ? <div className="muted">{e.detail}</div> : null}
        </li>
      ))}
    </ol>
  );
}
