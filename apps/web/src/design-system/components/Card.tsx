'use client';

import type { CSSProperties, ReactNode } from 'react';
import { cx } from './cx';
import { Button } from './Button';

/** Props of Card. */
export interface CardProps {
  title?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}
/** A boxed surface, only for things that are truly separate. */
export function Card({ title, className, style, children }: CardProps) {
  return (
    <section className={cx('ivu-card', className)} style={style}>
      {title ? <h2 className="ivu-card-title">{title}</h2> : null}
      {children}
    </section>
  );
}

/** Props of NextStepCard. */
export interface NextStepCardProps {
  title: string;
  meta?: string;
  actionLabel?: string;
  href?: string;
  onAction?: () => void;
}
/** The "Up next" block: top left of every home screen. */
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
        <Button variant="primary" href={href} size="lg" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </section>
  );
}

/** Props of StatTile. */
export interface StatTileProps {
  label: string;
  value: string;
  note?: string;
  trend?: 'good' | 'warn' | 'bad';
}
const TREND = { good: 'var(--success)', warn: 'var(--warning)', bad: 'var(--danger)' };
/** One number with its label. */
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
