'use client';

import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';

/** Props of StatusChip. */
export interface StatusChipProps {
  tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  dot?: boolean;
  children: ReactNode;
}
/** Status is a word: coloured text with a small square. */
export function StatusChip({ tone = 'neutral', dot, children }: StatusChipProps) {
  return (
    <span className={`ivu-chip ivu-chip-${tone}`}>
      {dot ? <span className="ivu-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** Props of AIBadge. */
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
