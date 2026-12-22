'use client';

import { onArrowKeys } from './arrowKeys';
import { useEffect, useState, type ReactNode } from 'react';
import { SegmentedControl } from './Forms';
import { Icon } from '../icons/Icon';

/** Props of Breadcrumb. */
export interface BreadcrumbProps {
  items: { label: string; href?: string }[];
}
/** Where the current page sits. */
export function Breadcrumb({ items }: BreadcrumbProps) {
  return (
    <nav aria-label="Breadcrumb" className="shell-crumbs">
      <ol>
        {items.map((it, i) => (
          <li key={it.label}>
            {it.href && i < items.length - 1 ? (
              <a href={it.href}>{it.label}</a>
            ) : (
              <span aria-current="page">{it.label}</span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

const SIZES = { Small: 0.9375, Medium: 1, Large: 1.125 } as const;
/** Text size control, on every page (README: readable for every age). Persists in localStorage. */
export function TextSizeControl() {
  const [val, setVal] = useState<keyof typeof SIZES>('Medium');
  // The saved size is read after mount so the server and the browser render the same markup.
  useEffect(() => {
    const saved = window.localStorage.getItem('ivu-text-size');
    if (saved && saved in SIZES) setVal(saved as keyof typeof SIZES);
  }, []);
  useEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(SIZES[val]));
  }, [val]);
  const apply = (v: string) => {
    const k = v as keyof typeof SIZES;
    setVal(k);
    window.localStorage.setItem('ivu-text-size', k);
  };
  return (
    <SegmentedControl label="Text size" options={Object.keys(SIZES)} value={val} onChange={apply} />
  );
}

/** Props of TopBar. */
export interface TopBarProps {
  /** Where the page sits; its first word is the person's context (the centre, the HQ console). */
  breadcrumb: BreadcrumbProps['items'];
  /**
   * The current portal's pages. Required, so a staff, franchise or headquarters page never sends
   * people to the student portal's Help or Notifications.
   */
  links: { help: string; notifications: string; search: string };
  /** What the search box finds, as the screen designs write it ("Search leads or students"). */
  search?: string;
  /** The Text size control; the three-size control when left out. */
  textSize?: ReactNode;
  right?: ReactNode;
  notifications?: number;
  onSearch?: (q: string) => void;
}
/**
 * The portal top bar of the screen designs (for example 03-student-portal page 01): the
 * breadcrumb, then search, Text size, Help and the notifications bell. The bell is the one control
 * drawn without a word, as in the designs; its name is written for screen readers. On narrow
 * screens the search box gives way to a written "Search" link to the same portal's search page,
 * so search stays reachable at every width.
 */
export function TopBar({
  breadcrumb,
  links,
  search = 'Search courses and help',
  textSize,
  right,
  notifications = 0,
  onSearch,
}: TopBarProps) {
  return (
    <div className="shell-topbar">
      <Breadcrumb items={breadcrumb} />
      <div className="shell-topbar-right">
        <form
          role="search"
          className="shell-search"
          onSubmit={(e) => {
            e.preventDefault();
            onSearch?.(String(new FormData(e.currentTarget).get('q') ?? ''));
          }}
        >
          <input
            name="q"
            type="search"
            className="ivu-input"
            aria-label={search}
            placeholder={search}
          />
        </form>
        <a className="shell-toplink shell-search-link" href={links.search}>
          <Icon name="search" size={18} />
          Search
        </a>
        {textSize ?? <TextSizeControl />}
        <a className="shell-toplink" href={links.help}>
          Help
        </a>
        <a className="shell-toplink shell-bell" href={links.notifications}>
          <Icon name="bell" size={22} />
          <span className="ivu-visually-hidden">
            Notifications{notifications ? `, ${notifications} new` : ''}
          </span>
          {notifications ? (
            <span className="shell-bell-count" aria-hidden="true">
              {notifications}
            </span>
          ) : null}
        </a>
        {right}
      </div>
    </div>
  );
}

/** Props of Tabs. */
export interface TabsProps {
  label: string;
  tabs: { id: string; label: string }[];
  current: string;
  onChange: (id: string) => void;
}
/** Underlined text tabs, not pills: the same look as SegmentedControl (`.ivu-seg`). */
export function Tabs({ label, tabs, current, onChange }: TabsProps) {
  return (
    <div role="tablist" aria-label={label} className="ivu-seg ivu-tabs" onKeyDown={onArrowKeys}>
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          type="button"
          aria-selected={t.id === current}
          tabIndex={t.id === current ? 0 : -1}
          onClick={() => onChange(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Placeholder shown while data loads. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="ivu-skeleton" role="status" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}
