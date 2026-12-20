'use client';

import { Icon, type IconName } from '../icons/Icon';

/** Props of NavItem. */
export interface NavItemProps {
  label: string;
  icon?: IconName;
  href?: string;
  current?: boolean;
  badge?: number;
  onClick?: () => void;
}
/** One entry of the side or bottom menu. */
export function NavItem({
  label,
  icon = 'home',
  href = '#',
  current,
  badge,
  onClick,
}: NavItemProps) {
  return (
    <a
      className="ivu-nav"
      href={href}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span>{label}</span>
      {badge ? <span className="ivu-nav-badge">{badge}</span> : null}
    </a>
  );
}
