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
  /**
   * What the badge counts, read after it by screen readers ("3 due"); the number alone would not
   * say what it is. Visual readers see only the number, as in the screen designs.
   */
  badgeLabel?: string;
}
/** One row of the side or bottom menu: icon plus a written label, never icon alone. */
export function NavItem({
  label,
  icon = 'home',
  href = '#',
  current,
  badge,
  badgeLabel,
}: NavItemProps) {
  return (
    <a className="ivu-nav" href={href} aria-current={current ? 'page' : undefined}>
      <Icon name={icon} />
      <span>{label}</span>
      {badge ? (
        <>
          <span className="ivu-nav-badge" aria-hidden="true">
            {badge}
          </span>
          {/* One phrase after a comma, so a screen reader reads "Appeals, 4 open". */}
          <span className="ivu-visually-hidden">{`, ${badge}${badgeLabel ? ` ${badgeLabel}` : ''}`}</span>
        </>
      ) : null}
    </a>
  );
}
