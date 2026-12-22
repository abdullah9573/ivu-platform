'use client';

import type { ReactNode } from 'react';
import { Icon } from '@/design-system';

/**
 * Building blocks of the portal screens as the owner's screen designs lay them out
 * (`Design/IVU portal UI design/`, for example 06-staff-portal page 02 and 07-franchise-and-hq
 * page 08): a page head with the title, one line of context and the actions on the right; a row
 * of figures; a main column with a side panel; facts as label and value rows; a shaded note; and
 * a list of checks. Only tokens and components of `Design/IVU design system/` are used.
 */

/** Props of PageHead. */
export interface PageHeadProps {
  title: string;
  /** One line under the title, parts joined by " · ". */
  meta?: ReactNode;
  /** The page's buttons, secondary first and the one primary last (Design principle 1). */
  actions?: ReactNode;
  /** A short status on the right when the page has no buttons, such as "7 of 12 checks done". */
  aside?: ReactNode;
  /** A leading element, such as a person's initials. */
  lead?: ReactNode;
}

/** The page title, its context line and its actions. */
export function PageHead({ title, meta, actions, aside, lead }: PageHeadProps) {
  return (
    <header className="screen-head">
      {lead ? <div className="screen-head-lead">{lead}</div> : null}
      <div className="screen-head-text">
        <h1>{title}</h1>
        {/* A div, not a p: the line may hold a loading skeleton or a banner, and a p cannot
            contain block content (invalid HTML and a hydration error). */}
        {meta ? <div className="screen-meta">{meta}</div> : null}
      </div>
      {actions ? <div className="screen-head-actions">{actions}</div> : null}
      {aside && !actions ? <div className="screen-head-aside">{aside}</div> : null}
    </header>
  );
}

/** A row of figures (StatTile), four across on a wide screen. */
export function StatRow({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="screen-stats" role="group" aria-label={label ?? 'Figures'}>
      {children}
    </div>
  );
}

/**
 * The main column and the side panel beside it; on a phone the panel follows the main column.
 * `even` gives both columns the same width, as the review and appeal designs do.
 */
export function Columns({
  main,
  side,
  even,
}: {
  main: ReactNode;
  side?: ReactNode;
  even?: boolean;
}) {
  return (
    <div
      className={
        side ? (even ? 'screen-columns screen-columns-even' : 'screen-columns') : undefined
      }
    >
      <div className="screen-main">{main}</div>
      {side ? <aside className="screen-side">{side}</aside> : null}
    </div>
  );
}

/** Props of Panel. */
export interface PanelProps {
  /** A small line above the title, such as "Refund · second approval". */
  eyebrow?: ReactNode;
  title?: string;
  subtitle?: ReactNode;
  /** A boxed panel holds a decision (Design principle 2: a box only for what is truly separate). */
  boxed?: boolean;
  label?: string;
  children?: ReactNode;
}

/** The side panel of a screen: the selected record or the decision to take. */
export function Panel({ eyebrow, title, subtitle, boxed, label, children }: PanelProps) {
  return (
    <section
      className={boxed ? 'screen-panel screen-panel-boxed' : 'screen-panel'}
      aria-label={label ?? title}
    >
      {eyebrow ? <p className="screen-eyebrow">{eyebrow}</p> : null}
      {title ? <h2 className="screen-panel-title">{title}</h2> : null}
      {subtitle ? <p className="screen-panel-sub">{subtitle}</p> : null}
      {children}
    </section>
  );
}

/** Facts as label and value rows, such as "Reason · Withdrew within 14 days". */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts screen-facts">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A shaded note with a small icon: a rule or a privacy line the reader should know. */
export function Note({ children }: { children: ReactNode }) {
  return (
    <div className="screen-note">
      <Icon name="info" />
      <div>{children}</div>
    </div>
  );
}

/** A section heading with an optional count or link on its right. */
export function SectionHead({
  title,
  right,
  level = 2,
}: {
  title: string;
  right?: ReactNode;
  level?: 2 | 3;
}) {
  const H = level === 2 ? 'h2' : 'h3';
  return (
    <div className="screen-section-head">
      <H>{title}</H>
      {right ? <span className="screen-section-right">{right}</span> : null}
    </div>
  );
}

/** The state of one check: done, being looked at, or not started. */
export type CheckState = 'done' | 'review' | 'todo';

const CHECK_MARK: Record<CheckState, ReactNode> = {
  done: <Icon name="check" />,
  review: '...',
  todo: '-',
};
const CHECK_WORD: Record<CheckState, string> = {
  done: 'Done',
  review: 'In review',
  todo: 'Not started',
};

/** One check of a list (a country launch, a franchise application): a mark, its words, a status. */
export function CheckRow({
  state,
  title,
  sub,
  status,
}: {
  state: CheckState;
  title: string;
  sub?: string;
  /** The status word; the state's own word when left out. */
  status?: string | null;
}) {
  return (
    <li className={`screen-check screen-check-${state}`}>
      <span className="screen-check-mark" aria-hidden="true">
        {CHECK_MARK[state]}
      </span>
      <span className="screen-check-text">
        <strong>{title}</strong>
        {sub ? <span className="muted">{sub}</span> : null}
      </span>
      {status === null ? null : (
        <span className="screen-check-status">{status ?? CHECK_WORD[state]}</span>
      )}
    </li>
  );
}

/** A small line of words under a set of buttons, saying what happens next. */
export function After({ children }: { children: ReactNode }) {
  return <p className="screen-after">{children}</p>;
}
