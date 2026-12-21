'use client';

import { useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from '@/lib/router';
import { Avatar, Dialog, Icon, NavItem, Select, TopBar } from '@/design-system';
import type { Membership } from '@/features/auth/identity';
import { initialsOf } from '@/features/auth/identity';
import { useAuth } from '@/features/auth/AuthContext';
import {
  membershipsFor,
  navFor,
  phoneBarFor,
  PORTALS,
  portalOfPath,
  topBarLinksFor,
  type NavEntry,
  type Portal,
} from '@/features/auth/portals';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { laterPhaseOf, showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { useCourse, useUnreadCount } from '@/lib/useApi';

/** True when a menu item is the current page: a portal home only matches itself. */
const isCurrent = (n: NavEntry, portal: Portal, pathname: string) =>
  n.href === portal.base ? pathname === portal.base : pathname.startsWith(n.href);

/** Props shared by the tenant picker and the account block. */
interface AccountProps {
  portal: Portal;
  tenants: Membership[];
  tenant: Membership | undefined;
  /** Closes the More sheet before moving on. */
  onDone?: () => void;
}

/** "Working for": shown only to a person with more than one tenant in this portal. */
function TenantPicker({ portal, tenants, tenant, onDone }: AccountProps) {
  const navigate = useNavigate();
  const { chooseTenant } = useAuth();
  if (tenants.length < 2) return null;
  return (
    <Select
      label="Working for"
      value={tenant?.tenantId ?? ''}
      onChange={(id) => {
        chooseTenant(portal.id, id);
        const next = tenants.find((t) => t.tenantId === id);
        onDone?.();
        navigate(navFor(portal.id, next?.permissions ?? [])[0]?.href ?? portal.base);
      }}
      options={tenants.map((t) => ({ value: t.tenantId, label: t.tenantName }))}
    />
  );
}

/** The signed-in person and Sign out: in the side menu, and under More on phones. */
function Account({ portal, tenant, onDone }: AccountProps) {
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  if (!user) return null;
  return (
    <div className="app-user">
      <div className="app-user-row">
        <Avatar initials={initialsOf(user.displayName)} name={user.displayName} size={40} />
        <div>
          <div className="app-user-name">
            {portal.id === 'student' ? (
              <a href="/app/profile">{user.displayName}</a>
            ) : (
              user.displayName
            )}
          </div>
          <div className="muted">{tenant?.tenantName}</div>
        </div>
      </div>
      {/* An action, so a real button; a 44px menu row like the items above it. */}
      <button
        type="button"
        className="ivu-nav app-signout"
        onClick={() => {
          onDone?.();
          signOut();
          navigate('/login');
        }}
      >
        <Icon name="logout" />
        <span>Sign out</span>
      </button>
    </div>
  );
}

/**
 * Breadcrumb names of portal pages that are not in the side menu, as the screen designs title them
 * (Design/IVU portal UI design/03-student-portal pages 08 and 09).
 */
const PAGE_CRUMBS: Record<string, string> = {
  '/app/profile': 'Profile and settings',
  '/app/enrolment': 'Enrolment',
  '/app/programme': 'Your programme',
  '/app/holds': 'Holds on your account',
};

/**
 * One shell for every portal (Design README, Layout). The menu comes from the permissions held in
 * the chosen tenant, never from a role name. Desktop: the side menu. Phones: a bottom bar of five
 * places, four menu items plus More, which opens the rest of the menu and the account.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user, tenantFor } = useAuth();
  // The More sheet remembers the page it was opened on, so it closes by itself once a link in
  // it moves to another page.
  const [moreAt, setMoreAt] = useState<string | null>(null);
  const moreOpen = moreAt === pathname;
  const closeMore = () => setMoreAt(null);
  const portal = PORTALS[portalOfPath(pathname)];
  const tenant = tenantFor(portal.id);
  const tenants = user ? membershipsFor(portal.id, user) : [];
  const nav = navFor(portal.id, tenant?.permissions ?? []);
  const phone = phoneBarFor(nav);
  const routeParams = useParams();
  // A later-phase page outside mock mode is not rendered, so its course is not fetched either.
  const coursePage =
    pathname.startsWith('/app/courses/') && (showLaterPhaseData() || !laterPhaseOf(pathname));
  const courseId = coursePage ? (routeParams.id ?? '') : '';
  const course = useCourse(courseId);

  const current = nav.find((n) => n.href !== portal.base && pathname.startsWith(n.href));
  const unread = useUnreadCount(portal.id === 'student');
  const extra = current ? undefined : PAGE_CRUMBS[pathname];
  const crumbs = [
    { label: nav[0]?.label ?? 'Home', href: nav[0]?.href ?? portal.base },
    ...(current && current.href !== nav[0]?.href
      ? [{ label: current.label, href: courseId ? current.href : undefined }]
      : []),
    ...(extra ? [{ label: extra }] : []),
    ...(courseId && course.data ? [{ label: `${course.data.code} ${course.data.title}` }] : []),
  ];
  const moreHoldsCurrent = phone.more.some((n) => isCurrent(n, portal, pathname));

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <nav className="app-sidebar" aria-label="Main">
        <a className="app-brand" href="/">
          Imperial Virtual University
        </a>
        <span className="muted app-portal">
          {portal.label}
          {tenant && portal.id === 'franchise' ? ` · ${tenant.tenantName}` : ''}
        </span>
        <TenantPicker portal={portal} tenants={tenants} tenant={tenant} />
        {nav.map((n) => (
          <NavItem
            key={n.href}
            label={n.label}
            icon={n.icon as never}
            href={n.href}
            current={isCurrent(n, portal, pathname)}
          />
        ))}
        <Account portal={portal} tenants={tenants} tenant={tenant} />
      </nav>
      <div className="app-main">
        <TopBar
          breadcrumb={crumbs}
          links={topBarLinksFor(portal.id)}
          notifications={unread.data ?? 0}
          onSearch={(q) => q && navigate(`${portal.base}/search?q=${encodeURIComponent(q)}`)}
        />
        <main id="main" className="app-page">
          <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
        </main>
      </div>
      {/* Phones only (CSS): the side menu above is hidden there, so only one menu is shown. */}
      <nav className="app-tabbar" aria-label="Main menu">
        {phone.bar.map((n) => (
          <NavItem
            key={n.href}
            label={n.label}
            icon={n.icon as never}
            href={n.href}
            current={isCurrent(n, portal, pathname)}
          />
        ))}
        <button
          type="button"
          className="ivu-nav"
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          data-current={moreHoldsCurrent || undefined}
          onClick={() => setMoreAt(pathname)}
        >
          <Icon name="more" />
          <span>More</span>
        </button>
      </nav>
      <Dialog open={moreOpen} title="More" onClose={closeMore}>
        <div className="app-more">
          {phone.more.map((n) => (
            <NavItem
              key={n.href}
              label={n.label}
              icon={n.icon as never}
              href={n.href}
              current={isCurrent(n, portal, pathname)}
            />
          ))}
          <TenantPicker portal={portal} tenants={tenants} tenant={tenant} onDone={closeMore} />
          <Account portal={portal} tenants={tenants} tenant={tenant} onDone={closeMore} />
        </div>
      </Dialog>
    </div>
  );
}
