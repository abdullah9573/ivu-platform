import type { Me, Membership, TenantType } from './identity';
import { APPLY_PERMISSION, type Permission, type PortalId } from './permissions';

/** One menu item. */
export interface NavEntry {
  label: string;
  icon: string;
  href: string;
  /** Needed to see the menu item and to open the page and the pages below it. */
  needs: Permission;
}
/** One signed-in area and its menu. */
export interface Portal {
  id: PortalId;
  label: string;
  base: string;
  nav: NavEntry[];
}

// Seven menu items at most per portal (design system principle 4).
/** Every portal and its menu, in the order a person with several is sent to them. */
export const PORTALS: Record<PortalId, Portal> = {
  student: {
    id: 'student',
    label: 'Student portal',
    base: '/app',
    nav: [
      { label: 'Home', icon: 'home', href: '/app', needs: 'sis.record.read_own' },
      { label: 'My courses', icon: 'book', href: '/app/courses', needs: 'sis.record.read_own' },
      { label: 'Timetable', icon: 'task', href: '/app/timetable', needs: 'sis.record.read_own' },
      { label: 'Grades', icon: 'chart', href: '/app/grades', needs: 'sis.record.read_own' },
      { label: 'Fees and payments', icon: 'card', href: '/app/fees', needs: 'sis.record.read_own' },
      { label: 'Requests', icon: 'inbox', href: '/app/requests', needs: 'sis.record.read_own' },
      { label: 'Ask your AI tutor', icon: 'ai', href: '/app/tutor', needs: 'sis.record.read_own' },
    ],
  },
  staff: {
    id: 'staff',
    label: 'Staff portal',
    base: '/staff',
    nav: [
      { label: 'Home', icon: 'home', href: '/staff', needs: 'assessment.moderation.resolve' },
      {
        label: 'Grade moderation',
        icon: 'check',
        href: '/staff/moderation',
        needs: 'assessment.moderation.resolve',
      },
      {
        label: 'Grade release',
        icon: 'chart',
        href: '/staff/release',
        needs: 'assessment.grade.release',
      },
      { label: 'Student records', icon: 'book', href: '/staff/records', needs: 'sis.record.read' },
      { label: 'Appeals', icon: 'task', href: '/staff/appeals', needs: 'assessment.appeal.decide' },
      { label: 'Finance', icon: 'card', href: '/staff/finance', needs: 'finance.refund.read' },
      {
        label: 'Support desk',
        icon: 'help',
        href: '/staff/support',
        needs: 'support.ticket.manage',
      },
    ],
  },
  franchise: {
    id: 'franchise',
    label: 'Franchise portal',
    base: '/franchise',
    nav: [
      { label: 'Dashboard', icon: 'home', href: '/franchise', needs: 'franchise.dashboard.read' },
      { label: 'Leads', icon: 'inbox', href: '/franchise/leads', needs: 'admissions.lead.manage' },
      {
        label: 'Learning centres',
        icon: 'book',
        href: '/franchise/centres',
        needs: 'franchise.room.manage',
      },
      { label: 'Staff', icon: 'task', href: '/franchise/staff', needs: 'core.membership.manage' },
      {
        label: 'Fees and royalties',
        icon: 'card',
        href: '/franchise/settlements',
        needs: 'finance.settlement.read',
      },
      {
        label: 'Student transfers',
        icon: 'inbox',
        href: '/franchise/transfers',
        needs: 'sis.transfer.accept',
      },
      {
        label: 'Quality and audits',
        icon: 'chart',
        href: '/franchise/quality',
        needs: 'franchise.audit.respond',
      },
    ],
  },
  hq: {
    id: 'hq',
    label: 'Headquarters',
    base: '/hq',
    nav: [
      { label: 'Overview', icon: 'home', href: '/hq', needs: 'franchise.network.read' },
      {
        label: 'Franchise applications',
        icon: 'inbox',
        href: '/hq/applications',
        needs: 'franchise.application.decide',
      },
      {
        label: 'Territories',
        icon: 'book',
        href: '/hq/territories',
        needs: 'franchise.territory.read',
      },
      { label: 'Contracts', icon: 'task', href: '/hq/contracts', needs: 'franchise.contract.read' },
      {
        label: 'Settlements',
        icon: 'card',
        href: '/hq/settlements',
        needs: 'finance.settlement.approve',
      },
      {
        label: 'Country approvals',
        icon: 'check',
        href: '/hq/authorizations',
        needs: 'curriculum.authorization.manage',
      },
      {
        label: 'Quality and audits',
        icon: 'chart',
        href: '/hq/quality',
        needs: 'franchise.audit.close',
      },
    ],
  },
};

type Granted = readonly string[];

const under = (path: string, href: string) => path === href || path.startsWith(`${href}/`);

/** Which kinds of tenant each portal belongs to. A student acts through their own record. */
const TENANTS: Record<PortalId, TenantType[] | null> = {
  student: null,
  staff: ['hq'],
  franchise: ['master_franchise', 'franchise', 'centre'],
  hq: ['hq'],
};

/** The menu items these permissions open. */
export const navFor = (portal: PortalId, granted: Granted): NavEntry[] =>
  PORTALS[portal].nav.filter((n) => granted.includes(n.needs));

/** The memberships that open a portal: the right kind of tenant and at least one menu item. */
export const membershipsFor = (portal: PortalId, me: Me): Membership[] =>
  me.memberships.filter(
    (m) =>
      (TENANTS[portal]?.includes(m.tenantType) ?? true) && navFor(portal, m.permissions).length > 0,
  );

/** The portal a path belongs to. Focus pages such as exams count as the student portal. */
export const portalOfPath = (path: string): PortalId =>
  (Object.values(PORTALS).find((p) => under(path, p.base))?.id ?? 'student') as PortalId;

/** True when this person may apply and follow applications. */
export const canApply = (me: Me): boolean =>
  me.memberships.some((m) => m.permissions.includes(APPLY_PERMISSION));

const isApplicantPath = (path: string) =>
  under(path, '/apply') || under(path, '/offer') || path === '/application-status';

/** Where to send this person. A portal home they cannot open falls back to their first page. */
export const homeFor = (me: Me): string => {
  for (const portal of Object.values(PORTALS)) {
    const membership = membershipsFor(portal.id, me)[0];
    if (membership) return navFor(portal.id, membership.permissions)[0]?.href ?? '/';
  }
  return canApply(me) ? '/application-status' : '/';
};

/** The most specific menu item decides. Pages with no item of their own only need portal access. */
export const canOpen = (path: string, portal: PortalId, granted: Granted): boolean => {
  if (navFor(portal, granted).length === 0) return false;
  // A portal home only matches itself; every other item also covers the pages below it.
  const match = PORTALS[portal].nav
    .filter((n) => (n.href === PORTALS[portal].base ? path === n.href : under(path, n.href)))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return match ? granted.includes(match.needs) : true;
};

/** Only pages this person may open are allowed after sign-in, never another site. */
export const safeNext = (next: string | null, me: Me): string => {
  if (next && next.startsWith('/') && !next.startsWith('//')) {
    const path = next.split(/[?#]/)[0] ?? '';
    if (!path.includes('..')) {
      if (isApplicantPath(path) && canApply(me)) return next;
      const portal = Object.values(PORTALS).find((p) => under(path, p.base));
      if (
        portal &&
        membershipsFor(portal.id, me).some((m) => canOpen(path, portal.id, m.permissions))
      )
        return next;
    }
  }
  return homeFor(me);
};
