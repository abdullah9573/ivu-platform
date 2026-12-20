'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';

/** Props of Button. */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ai' | 'danger';
  size?: 'md' | 'lg';
  href?: string;
  children?: ReactNode;
}

/** One `primary` per screen. Label starts with a verb. */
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
  if (href)
    return (
      <a className={cls} href={href}>
        {children}
      </a>
    );
  return (
    <button type="button" className={cls} {...rest}>
      {children}
    </button>
  );
}
