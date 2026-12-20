import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { StatusChip } from './Chips';

/** One dated event of a timeline. */
export interface TimelineEvent {
  id: string;
  title: string;
  when?: string;
  detail?: ReactNode;
  state?: 'done' | 'now' | 'next';
}

/**
 * A vertical list of what happened and what comes next, on a hairline. The state is written,
 * never shown by colour alone (Design accessibility): done events carry a tick and the word
 * "Done" for screen readers, the current one a "Now" StatusChip and `aria-current`.
 */
export function Timeline({ events, label }: { events: TimelineEvent[]; label: string }) {
  return (
    <ol className="ivu-timeline" aria-label={label}>
      {events.map((e) => {
        const state = e.state ?? 'done';
        return (
          <li key={e.id} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
            <span className="ivu-timeline-title">
              {state === 'done' ? (
                <>
                  <Icon name="check" size={16} />
                  <span className="ivu-visually-hidden">Done: </span>
                </>
              ) : null}
              {e.title}
              {state === 'now' ? <StatusChip tone="info">Now</StatusChip> : null}
            </span>
            {e.when ? <span className="ivu-timeline-when">{e.when}</span> : null}
            {e.detail ? <div className="ivu-timeline-detail">{e.detail}</div> : null}
          </li>
        );
      })}
    </ol>
  );
}
