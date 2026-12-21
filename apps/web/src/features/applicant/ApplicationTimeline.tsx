'use client';

import { StatusChip } from '@/design-system';
import { formatDate } from '@/lib/format';
import type { Application, Offer } from './contracts';
import { EVENT_TITLES, STATUS } from './messages';

/**
 * "Your application" of the owner's design ("2. Public site and sign-in", page 18): each step with
 * its date and, on the right, its state as a word (Design principle 5). The last event is where
 * the application is now; an open offer adds the applicant's own next step.
 */
export function ApplicationTimeline({ app, offer }: { app: Application; offer?: Offer }) {
  const last = app.history.length - 1;
  const items = app.history.map((e, i) => ({
    key: `${e.status}-${e.at}`,
    title: EVENT_TITLES[e.status] ?? e.status,
    when: formatDate(e.at),
    state: i === last ? 'now' : 'done',
    word: i === last ? STATUS[app.status].label : 'Done',
    tone: i === last ? STATUS[app.status].tone : ('success' as const),
  }));
  if (offer?.status === 'issued')
    items.push({
      key: 'reply',
      title: 'Reply to your offer',
      when: `By ${formatDate(offer.expiresAt)}`,
      state: 'waiting',
      word: 'Waiting for you',
      tone: 'warning',
    });
  return (
    <ol
      className="applicant-timeline"
      aria-label={`Steps of your application for ${app.programmeTitle}`}
    >
      {items.map((it) => (
        <li
          key={it.key}
          data-state={it.state}
          aria-current={it.state === 'now' ? 'step' : undefined}
        >
          <span className="dot" aria-hidden="true" />
          <span className="what">
            {it.title}
            <span className="when">{it.when}</span>
          </span>
          <StatusChip tone={it.tone}>{it.word}</StatusChip>
        </li>
      ))}
    </ol>
  );
}
