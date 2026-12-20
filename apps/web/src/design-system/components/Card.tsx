'use client';

import type { CSSProperties, ReactNode } from 'react';
import { cx } from './cx';
import { Button } from './Button';

/** Props of Card, as the Design folder's `index.d.ts` (`CardProps`). */
export interface CardProps {
  title?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}
/**
 * One topic under a hairline: a top `line` border, 20px above the content, no box, no shadow.
 * This is the rendered reference (bundle.css `.ivu-card`), not the boxed card its README
 * describes (design conflict C3, decision log 2026-12-21; principle 2: space and lines, not boxes).
 */
export function Card({ title, className, style, children }: CardProps) {
  return (
    <section className={cx('ivu-card', className)} style={style}>
      {title ? <h2 className="ivu-card-title">{title}</h2> : null}
      {children}
    </section>
  );
}

/** Props of NextStepCard, as the Design folder's `index.d.ts` (`NextStepCardProps`). */
export interface NextStepCardProps {
  title: string;
  meta?: string;
  actionLabel?: string;
  href?: string;
  onAction?: () => void;
}
/**
 * The "Up next" block, first on every home screen (principle 1). As the rendered reference
 * (bundle.js): a white block with a hairline below and a large default (secondary) button, not
 * the navy card its README describes (design conflict C1, decision log 2026-12-21). `onAction`
 * fires on click with or without `href`.
 */
export function NextStepCard({ title, meta, actionLabel, href, onAction }: NextStepCardProps) {
  return (
    <section className="ivu-next" aria-label="Up next">
      <div
        style={{
          flex: '1 1 380px',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-2)',
        }}
      >
        <span className="ivu-next-over">Up next</span>
        <span className="ivu-next-title">{title}</span>
        {meta ? <span className="ivu-next-meta">{meta}</span> : null}
      </div>
      {actionLabel ? (
        <Button href={href} size="lg" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </section>
  );
}

/** Props of StatTile, as the Design folder's `index.d.ts` (`StatTileProps`). */
export interface StatTileProps {
  label: string;
  value: string;
  note?: string;
  trend?: 'good' | 'warn' | 'bad';
}
const TREND = { good: 'var(--success)', warn: 'var(--warning)', bad: 'var(--danger)' };
/** A labelled number with one line of context; `trend` colours the note. */
export function StatTile({ label, value, note, trend }: StatTileProps) {
  return (
    <div className="ivu-stat">
      <span className="ivu-stat-label">{label}</span>
      <span className="ivu-stat-value">{value}</span>
      {note ? (
        <span
          className="ivu-stat-note"
          style={{ color: trend ? TREND[trend] : 'var(--ink-secondary)' }}
        >
          {note}
        </span>
      ) : null}
    </div>
  );
}
