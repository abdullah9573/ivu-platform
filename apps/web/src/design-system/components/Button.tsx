'use client';

import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';
import { buttonHref } from '@/lib/safeHref';
import { cx } from './cx';

/**
 * Props of Button, as the Design folder's `index.d.ts` (`ButtonProps`), plus `children` and the
 * link-only `target` and `rel`, which a button's attributes do not have.
 */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** `primary` once per screen; `secondary` (the default) for every other action. */
  variant?: 'primary' | 'secondary' | 'ai' | 'danger';
  /** `lg` (48px) for the main action at the end of a form; `md` is 44px. */
  size?: 'md' | 'lg';
  /** Renders a link that looks like a button. Only a relative or an `https:` link is kept. */
  href?: string;
  /** App extra, links only: where the link opens (`_blank` always adds `noopener noreferrer`). */
  target?: AnchorHTMLAttributes<HTMLAnchorElement>['target'];
  /** App extra, links only: the link's relation. */
  rel?: string;
  children?: ReactNode;
}

// Props a disabled or refused link keeps: they describe it, none of them acts.
const INERT = /^(id|title|aria-.+|data-.+)$/;
function inertProps(p: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(p).filter(([k]) => INERT.test(k)));
}

/**
 * The `rel` of a link that opens a new tab: the caller's values plus `noopener noreferrer`, without
 * `opener`, so the new tab never gets a handle on this page.
 */
function newTabRel(rel?: string) {
  const words = (rel ?? '').split(/\s+/).filter((w) => w && w.toLowerCase() !== 'opener');
  return [...new Set([...words, 'noopener', 'noreferrer'])].join(' ');
}

/**
 * One clear action, verb first. As the Design's bundle.js, every other prop (`onClick`, `id`,
 * `aria-*`, `data-*`, `target`) reaches the element, the `<a>` included. A link that is
 * disabled, or whose `href` is not relative or `https:` (SEC-05), renders as a link with no
 * `href`, `aria-disabled` and only inert props (no `on*` handler, no `tabIndex`), so it cannot
 * be followed, clicked or focused.
 */
export function Button({
  variant = 'secondary',
  size = 'md',
  href,
  className,
  children,
  ...rest
}: ButtonProps) {
  const cls = cx(
    'ivu-btn',
    variant !== 'secondary' && `ivu-btn-${variant}`,
    size === 'lg' && 'ivu-btn-lg',
    className,
  );
  if (href) {
    const { disabled, ...anchorRest } = rest;
    const safe = disabled ? undefined : buttonHref(href);
    if (safe === undefined) {
      // A disabled or refused link keeps only inert props: no handler, no tab stop, no target.
      return (
        <a
          {...inertProps(anchorRest)}
          className={cls}
          // Without href an <a> has no role; a disabled link is still announced as a link.
          role="link"
          aria-disabled
        >
          {children}
        </a>
      );
    }
    // A button's `type` ("submit") means nothing on a link.
    const props = { ...anchorRest, type: undefined } as AnchorHTMLAttributes<HTMLAnchorElement>;
    return (
      <a
        {...props}
        className={cls}
        href={safe}
        rel={props.target === '_blank' ? newTabRel(props.rel) : props.rel}
      >
        {children}
      </a>
    );
  }
  // target and rel are link-only; a <button> does not get them.
  const buttonRest = { ...rest, target: undefined, rel: undefined };
  return (
    <button type="button" {...buttonRest} className={cls}>
      {children}
    </button>
  );
}
