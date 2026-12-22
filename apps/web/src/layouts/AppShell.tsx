'use client';

import { useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from '@/lib/router';
import { Dialog, Icon, NavItem, Select, TopBar } from '@/design-system';
import type { Membership } from '@/features/auth/identity';
import { useAuth } from '@/features/auth/AuthContext';
import {
  activeMenuFor,
  firstPageOf,
  isCurrentItem,
  membershipsFor,
  phoneBarFor,
  PORTALS,
  portalOfPath,
  sideMenuOf,
  topBarLinksFor,
  type NavEntry,
  type Portal,
} from '@/features/auth/portals';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { laterPhaseOf, showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { useCourse, useMyPrograms, useUnreadCount } from '@/lib/useApi';
import { TextSizeMenu } from './TextSizeMenu';
import { COUNT_WORDS, useMenuCounts, type MenuCounts } from './useMenuCounts';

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
        navigate(firstPageOf(portal.id, next?.permissions ?? []) ?? portal.base);
      }}
      options={tenants.map((t) => ({ value: t.tenantId, label: t.tenantName }))}
    />
  );
}

/**
 * The signed-in person and Sign out, at the foot of the side menu and under More on phones, as the
 * screen designs show it (for example 07-franchise-and-hq page 01): the name, one line of
 * context, and Sign out as a quiet underlined action. The context line is the student's programme
 * and, for staff, the tenant they work for: the session carries no job titles (identity only).
 */
function Account({ portal, tenant, onDone }: AccountProps) {
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  const student = portal.id === 'student';
  const programs = useMyPrograms(student && Boolean(user));
  if (!user) return null;
  const program = programs.data?.find((p) => p.status === 'active') ?? programs.data?.[0];
  return (
    <div className="app-user">
      <div className="app-user-name">
        {student ? <a href="/app/profile">{user.displayName}</a> : user.displayName}
      </div>
      <div className="app-user-context">
        {student ? (program?.programName ?? tenant?.tenantName) : tenant?.tenantName}
      </div>
      {/* An action, so a real button, drawn as the designs' underlined "Sign out". */}
      <button
        type="button"
        className="app-signout"
        onClick={() => {
          onDone?.();
          signOut();
          navigate('/login');
        }}
      >
        Sign out
      </button>
    </div>
  );
}

/** One menu item with its count, if it has one. */
function MenuItem({
  n,
  portal,
  pathname,
  counts,
  phone,
}: {
  n: NavEntry;
  portal: Portal;
  pathname: string;
  counts: MenuCounts;
  phone?: boolean;
}) {
  const count = n.count ? counts[n.count] : undefined;
  return (
    <NavItem
      label={phone ? (n.phoneLabel ?? n.label) : n.label}
      icon={n.icon as never}
      href={n.href}
      current={isCurrentItem(n, portal, pathname)}
      badge={phone ? undefined : count}
      badgeLabel={n.count ? COUNT_WORDS[n.count] : undefined}
    />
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
 * One shell for every portal, laid out as the portal screen designs (Design/IVU portal UI design;
 * owner decision 2026-12-22, menus). The menu comes from the permissions held in the chosen
 * tenant, never from a role name. Desktop: the side menu (the university's name, the portal's
 * name, the menu with its counts, then the person and Sign out at the foot) beside the top bar
 * (the person's context as the breadcrumb's first word, search, Text size, Help, notifications).
 * Phones: a bottom bar of five places, four menu items plus More, which opens the rest of the
 * menu and the account.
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
  const { menu, group, others } = activeMenuFor(portal.id, tenant?.permissions ?? [], pathname);
  const side = sideMenuOf(menu);
  const mainItems = side.filter((n) => !n.section);
  const operations = side.filter((n) => n.section === 'operations');
  const phone = phoneBarFor(menu);
  const counts = useMenuCounts(side);
  const routeParams = useParams();
  // A later-phase page outside mock mode is not rendered, so its course is not fetched either.
  const coursePage =
    pathname.startsWith('/app/courses/') && (showLaterPhaseData() || !laterPhaseOf(pathname));
  const courseId = coursePage ? (routeParams.id ?? '') : '';
  const course = useCourse(courseId);

  const current = menu.find((n) => n.href !== portal.base && isCurrentItem(n, portal, pathname));
  const unread = useUnreadCount(portal.id === 'student');
  const extra = current ? undefined : PAGE_CRUMBS[pathname];
  // The first word is the person's context, as each portal's screen designs show it: the
  // student's Home, the centre's name (07-franchise-and-hq page 01), the HQ console, or the staff
  // menu's name ("Registry / Results release", 05-registry-and-exam-board page 01).
  const home = menu.find((n) => !n.phoneOnly)?.href ?? portal.base;
  const context = group?.crumb ?? portal.crumb ?? tenant?.tenantName ?? portal.label;
  const crumbs = [
    { label: context, href: home },
    ...(current ? [{ label: current.label, href: courseId ? current.href : undefined }] : []),
    ...(extra ? [{ label: extra }] : []),
    ...(courseId && course.data ? [{ label: `${course.data.code} ${course.data.title}` }] : []),
  ];
  const moreHoldsCurrent = phone.more.some((n) => isCurrentItem(n, portal, pathname));
  const item = (n: NavEntry, onPhone?: boolean) => (
    <MenuItem
      key={n.href}
      n={n}
      portal={portal}
      pathname={pathname}
      counts={counts}
      phone={onPhone}
    />
  );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <nav className="app-sidebar" aria-label="Main">
        <a className="app-brand" href="/">
          Imperial Virtual University
        </a>
        <span className="app-portal">{group?.label ?? portal.label}</span>
        <TenantPicker portal={portal} tenants={tenants} tenant={tenant} />
        {mainItems.map((n) => item(n))}
        {operations.length > 0 ? (
          <>
            {/* The HQ areas with no screen design yet, below the design's eight items. */}
            <div className="app-menu-section">Operations</div>
            {operations.map((n) => item(n))}
          </>
        ) : null}
        {others.length > 0 ? (
          <>
            <div className="app-menu-section">Also open</div>
            {others.map((o) => (
              <a key={o.group.id} className="app-menu-switch" href={o.href}>
                {o.group.label}
              </a>
            ))}
          </>
        ) : null}
        <Account portal={portal} tenants={tenants} tenant={tenant} />
      </nav>
      <div className="app-main">
        <TopBar
          breadcrumb={crumbs}
          links={topBarLinksFor(portal.id)}
          search={group?.search ?? portal.search}
          textSize={<TextSizeMenu variant="portal" />}
          notifications={unread.data ?? 0}
          onSearch={(q) => q && navigate(`${portal.base}/search?q=${encodeURIComponent(q)}`)}
        />
        <main id="main" className="app-page">
          <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
        </main>
      </div>
      {/* Phones only (CSS): the side menu above is hidden there, so only one menu is shown. */}
      <nav className="app-tabbar" aria-label="Main menu">
        {phone.bar.map((n) => item(n, true))}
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
          {phone.more.map((n) => item(n))}
          {others.map((o) => (
            <a key={o.group.id} className="app-menu-switch" href={o.href}>
              {o.group.label}
            </a>
          ))}
          <TenantPicker portal={portal} tenants={tenants} tenant={tenant} onDone={closeMore} />
          <Account portal={portal} tenants={tenants} tenant={tenant} onDone={closeMore} />
        </div>
      </Dialog>
    </div>
  );
}
