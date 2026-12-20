'use client';

import { Icon, type IconName } from '../icons/Icon';

/**
 * Props of NavItem, as the Design folder's `index.d.ts` (`NavItemProps`). `icon` takes any icon
 * of the app's set, a superset of the Design's eight.
 */
export interface NavItemProps {
  label: string;
  icon?: IconName;
  href?: string;
  current?: boolean;
  badge?: number;
}
/** One row of the side or bottom menu: icon plus a written label, never icon alone. */
export function NavItem({ label, icon = 'home', href = '#', current, badge }: NavItemProps) {
  return (
    <a className="ivu-nav" href={href} aria-current={current ? 'page' : undefined}>
      <Icon name={icon} />
      <span>{label}</span>
      {badge ? <span className="ivu-nav-badge">{badge}</span> : null}
    </a>
  );
}
