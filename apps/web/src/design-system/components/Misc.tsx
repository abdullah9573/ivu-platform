'use client';

import type { ReactNode } from 'react';
import { cx } from './cx';

/** Props of Avatar. */
export interface AvatarProps {
  initials: string;
  name: string;
  size?: number;
  ai?: boolean;
}
/** A person's initials in a circle. */
export function Avatar({ initials, name, size = 40, ai }: AvatarProps) {
  return (
    <span
      className={cx('ivu-avatar', ai && 'ivu-avatar-ai')}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
      role="img"
      aria-label={name}
    >
      {initials}
    </span>
  );
}

/** One box of the live class whiteboard. */
export interface WhiteboardNodeProps {
  kind?: 'input' | 'process' | 'result';
  sub?: string;
  children: ReactNode;
}
/** blue = input, amber = process, green = result. Whiteboard only. */
export function WhiteboardNode({ kind = 'input', sub, children }: WhiteboardNodeProps) {
  return (
    <div className={`ivu-wb ivu-wb-${kind}`}>
      <span>{children}</span>
      {sub ? <span className="ivu-wb-sub">{sub}</span> : null}
    </div>
  );
}
