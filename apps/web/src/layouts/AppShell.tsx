'use client';

import type { ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from '@/lib/router';
import { Avatar, NavItem, Select, TopBar } from '@/design-system';
import { initialsOf } from '@/features/auth/identity';
import { useAuth } from '@/features/auth/AuthContext';
import { membershipsFor, navFor, PORTALS, portalOfPath } from '@/features/auth/portals';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { laterPhaseOf, showLaterPhaseData } from '@/features/later-phase/laterPhase';
import { useCourse, useUnreadCount } from '@/lib/useApi';

/** One shell for every portal. The menu comes from the permissions held in the chosen tenant. */
export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user, signOut, tenantFor, chooseTenant } = useAuth();
  const portal = PORTALS[portalOfPath(pathname)];
  const tenant = tenantFor(portal.id);
  const tenants = user ? membershipsFor(portal.id, user) : [];
  const nav = navFor(portal.id, tenant?.permissions ?? []);
  const routeParams = useParams();
  // A later-phase page outside mock mode is not rendered, so its course is not fetched either.
  const coursePage =
    pathname.startsWith('/app/courses/') && (showLaterPhaseData() || !laterPhaseOf(pathname));
  const courseId = coursePage ? (routeParams.id ?? '') : '';
  const course = useCourse(courseId);

  const current = nav.find((n) => n.href !== portal.base && pathname.startsWith(n.href));
  const unread = useUnreadCount(portal.id === 'student');
  const crumbs = [
    { label: nav[0]?.label ?? 'Home', href: nav[0]?.href ?? portal.base },
    ...(current && current.href !== nav[0]?.href
      ? [{ label: current.label, href: courseId ? current.href : undefined }]
      : []),
    ...(courseId && course.data ? [{ label: `${course.data.code} ${course.data.title}` }] : []),
  ];

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <nav className="app-sidebar" aria-label="Main">
        <a className="app-brand" href="/">
          Imperial Virtual University
        </a>
        <span className="muted" style={{ marginBottom: 'var(--space-2)' }}>
          {portal.label}
          {tenant && portal.id === 'franchise' ? ` · ${tenant.tenantName}` : ''}
        </span>
        {tenants.length > 1 ? (
          <Select
            label="Working for"
            value={tenant?.tenantId ?? ''}
            onChange={(id) => {
              chooseTenant(portal.id, id);
              const next = tenants.find((t) => t.tenantId === id);
              navigate(navFor(portal.id, next?.permissions ?? [])[0]?.href ?? portal.base);
            }}
            options={tenants.map((t) => ({ value: t.tenantId, label: t.tenantName }))}
          />
        ) : null}
        {nav.map((n) => (
          <NavItem
            key={n.href}
            label={n.label}
            icon={n.icon as never}
            href={n.href}
            current={
              n.href === portal.base ? pathname === portal.base : pathname.startsWith(n.href)
            }
          />
        ))}
        {user ? (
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
            <a
              href="/login"
              onClick={(e) => {
                e.preventDefault();
                signOut();
                navigate('/login');
              }}
            >
              Sign out
            </a>
          </div>
        ) : null}
      </nav>
      <div className="app-main">
        <TopBar
          breadcrumb={crumbs}
          notifications={unread.data ?? 0}
          onSearch={(q) => q && navigate(`${portal.base}/search?q=${encodeURIComponent(q)}`)}
        />
        <main id="main" className="app-page">
          <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
        </main>
      </div>
    </div>
  );
}
