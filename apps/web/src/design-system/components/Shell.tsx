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
  breadcrumb: BreadcrumbProps['items'];
  right?: ReactNode;
  notifications?: number;
  onSearch?: (q: string) => void;
}
/** README: breadcrumb, search, Text size, Help, notifications. Every control has a written label. */
export function TopBar({ breadcrumb, right, notifications = 0, onSearch }: TopBarProps) {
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
          <Icon name="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4" size={18} />
          <input
            name="q"
            type="search"
            className="ivu-input"
            aria-label="Search courses and help"
            placeholder="Search"
          />
        </form>
        <a className="shell-toplink" href="/app/help">
          <Icon name="help" size={18} />
          Help
        </a>
        <a className="shell-toplink" href="/app/notifications">
          <Icon name="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7zM10 20a2 2 0 0 0 4 0" size={18} />
          Notifications
          {notifications ? (
            <span className="ivu-nav-badge" aria-label={`${notifications} new`}>
              {notifications}
            </span>
          ) : null}
        </a>
        <TextSizeControl />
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
