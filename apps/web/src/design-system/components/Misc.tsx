'use client';

import type { ReactNode } from 'react';
import { cx } from './cx';

/** Props of Avatar, as the Design folder's `index.d.ts` (`AvatarProps`). */
export interface AvatarProps {
  initials: string;
  name: string;
  size?: number;
  ai?: boolean;
}
/**
 * A person's initials in a circle; for an AI professor (`ai`) one serif letter on sage, so nobody
 * mistakes an AI for a person (Avatar README and preview). An `ai` avatar shows only the first
 * letter of `initials`, whatever is passed.
 */
export function Avatar({ initials, name, size = 40, ai }: AvatarProps) {
  return (
    <span
      className={cx('ivu-avatar', ai && 'ivu-avatar-ai')}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
      role="img"
      aria-label={name}
    >
      {ai ? initials.trim().charAt(0).toUpperCase() : initials}
    </span>
  );
}

/** Props of WhiteboardNode, as the Design folder's `index.d.ts` (`WhiteboardNodeProps`). */
export interface WhiteboardNodeProps {
  kind?: 'input' | 'process' | 'result';
  sub?: string;
  children: ReactNode;
}
/** One block the AI professor draws: blue = input, amber = process, green = result. */
export function WhiteboardNode({ kind = 'input', sub, children }: WhiteboardNodeProps) {
  return (
    <div className={`ivu-wb ivu-wb-${kind}`}>
      <span>{children}</span>
      {sub ? <span className="ivu-wb-sub">{sub}</span> : null}
    </div>
  );
}

/** Props of Whiteboard. */
export interface WhiteboardProps {
  /** The name of the board for screen readers ("Whiteboard: key, then hash function"). */
  label: string;
  children: ReactNode;
}
/**
 * The dotted white board surface (bundle.css `.ivu-board`, radius-xl) that holds the
 * WhiteboardNodes and notes, as the WhiteboardNode preview. App-only: the Design has the class,
 * not a component.
 */
export function Whiteboard({ label, children }: WhiteboardProps) {
  return (
    <div className="ivu-board" role="group" aria-label={label}>
      {children}
    </div>
  );
}

/** A handwritten note on the whiteboard (`handwriting` style in `wb-note`, Caveat). */
export function WhiteboardNote({ children }: { children: ReactNode }) {
  return <span className="ivu-wb-note">{children}</span>;
}
