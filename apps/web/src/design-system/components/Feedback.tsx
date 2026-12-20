'use client';

import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { Button } from './Button';
import { cx } from './cx';

/** Props of ProgressBar, as the Design folder's `index.d.ts` (`ProgressBarProps`). */
export interface ProgressBarProps {
  value: number;
  label?: string;
  valueText?: string;
  tone?: 'default' | 'good' | 'warn';
}
const FILL = {
  default: 'var(--primary)',
  good: 'var(--success-solid)',
  warn: 'var(--warning-solid)',
};
/** How far something is, with the value also written as text ("64% complete"). */
export function ProgressBar({ value, label, valueText, tone = 'default' }: ProgressBarProps) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="ivu-progress">
      {label ? (
        // As bundle.js: a 14px label row (0.875rem, so the Text size control scales it).
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: '0.875rem',
            gap: 'var(--space-3)',
          }}
        >
          <span>{label}</span>
          <span style={{ fontWeight: 600 }}>{valueText ?? `${pct}%`}</span>
        </div>
      ) : null}
      <div
        className="ivu-progress-track"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={valueText}
        aria-label={label}
      >
        <div className="ivu-progress-fill" style={{ width: `${pct}%`, background: FILL[tone] }} />
      </div>
    </div>
  );
}

/** Props of Stepper, as the Design folder's `index.d.ts` (`StepperProps`). */
export interface StepperProps {
  steps: string[];
  current: number;
  label?: string;
}
/** Numbered steps of a 3 to 5 part flow: done steps show a tick, the current one is navy. */
export function Stepper({ steps, current, label = 'Steps' }: StepperProps) {
  return (
    <ol className="ivu-steps" aria-label={label}>
      {steps.map((s, i) => {
        const n = i + 1;
        const st = n < current ? 'done' : n === current ? 'now' : 'todo';
        return (
          <li
            key={s}
            className={cx('ivu-step', st !== 'todo' && `ivu-step-${st}`)}
            aria-current={st === 'now' ? 'step' : undefined}
          >
            <span className="ivu-step-num">{st === 'done' ? '✓' : n}</span>
            {s}
          </li>
        );
      })}
    </ol>
  );
}

/** Props of Banner, as the Design folder's `index.d.ts` (`BannerProps`). */
export interface BannerProps {
  tone?: 'info' | 'warning' | 'danger' | 'success';
  title?: string;
  children: ReactNode;
}
const BANNER_ICON = { info: 'info', warning: 'alert', danger: 'alert', success: 'check' } as const;
/**
 * A short message inside the page. As the rendered reference, radius-md (4px), not the README's
 * radius-lg for alerts (design conflict C4, decision log 2026-12-21). `danger` is announced.
 */
export function Banner({ tone = 'info', title, children }: BannerProps) {
  return (
    <div className={`ivu-banner ivu-banner-${tone}`} role={tone === 'danger' ? 'alert' : 'note'}>
      <Icon name={BANNER_ICON[tone]} />
      <div>
        {title ? <strong>{title} </strong> : null}
        {children}
      </div>
    </div>
  );
}

/** Props of EmptyState, as the Design folder's `index.d.ts` (`EmptyStateProps`). */
export interface EmptyStateProps {
  title: string;
  text?: string;
  icon?: string;
  actionLabel?: string;
  href?: string;
  onAction?: () => void;
}
/**
 * What a screen shows when there is nothing yet, with at most one way forward. As the rendered
 * reference: a dashed box with the icon in a tinted circle and a primary action, although the
 * icon rules say no filled tiles behind icons (design conflict C9, decision log 2026-12-21).
 * `onAction` fires on click with or without `href`.
 */
export function EmptyState({
  title,
  text,
  icon = 'inbox',
  actionLabel,
  href,
  onAction,
}: EmptyStateProps) {
  return (
    <div className="ivu-empty">
      <span className="ivu-empty-icon">
        <Icon name={icon} size={24} />
      </span>
      <h3 className="ivu-empty-title">{title}</h3>
      {text ? <p className="ivu-empty-text">{text}</p> : null}
      {actionLabel ? (
        <Button variant="primary" href={href} onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}
