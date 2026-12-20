'use client';

import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { Button } from './Button';
import { cx } from './cx';

/** Props of ProgressBar. */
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
/** Progress of one thing, with its label. */
export function ProgressBar({ value, label, valueText, tone = 'default' }: ProgressBarProps) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="ivu-progress">
      {label ? (
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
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
        aria-label={label}
      >
        <div className="ivu-progress-fill" style={{ width: `${pct}%`, background: FILL[tone] }} />
      </div>
    </div>
  );
}

/** Props of Stepper. */
export interface StepperProps {
  steps: string[];
  current: number;
  label?: string;
}
/** The steps of a form and where the person is. */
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

/** Props of Banner. */
export interface BannerProps {
  tone?: 'info' | 'warning' | 'danger' | 'success';
  title?: string;
  children: ReactNode;
}
const BANNER_ICON = { info: 'info', warning: 'alert', danger: 'alert', success: 'check' } as const;
/** A message about the whole page. */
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

/** Props of EmptyState. */
export interface EmptyStateProps {
  title: string;
  text?: string;
  icon?: string;
  actionLabel?: string;
  href?: string;
  onAction?: () => void;
}
/** Says why there is nothing to show and what to do. */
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
