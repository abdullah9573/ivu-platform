'use client';

import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';

/** Props of StatusChip, as the Design folder's `index.d.ts` (`StatusChipProps`). */
export interface StatusChipProps {
  /** neutral: not started; info: new; success: done; warning: due soon; danger: overdue. */
  tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  /** The small square. Only for live states ("Live"), as the StatusChip README and preview. */
  dot?: boolean;
  children: ReactNode;
}
/** Status is a word in colour (principle 5), never colour alone, never a pill. */
export function StatusChip({ tone = 'neutral', dot, children }: StatusChipProps) {
  return (
    <span className={`ivu-chip ivu-chip-${tone}`}>
      {dot ? <span className="ivu-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** Props of AIBadge, as the Design folder's `index.d.ts` (`AIBadgeProps`). */
export interface AIBadgeProps {
  checkedBy?: string;
  children?: ReactNode;
}
/** Anything an AI wrote carries this badge and shows if a person checked it. */
export function AIBadge({ checkedBy, children }: AIBadgeProps) {
  return (
    <span className="ivu-chip ivu-chip-ai">
      <Icon name="ai" size={14} />
      {checkedBy ? `AI · checked by ${checkedBy}` : (children ?? 'AI')}
    </span>
  );
}
