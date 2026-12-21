import type { Me, Membership, TenantType } from './identity';
import {
  APPLY_PERMISSION,
  isFranchiseLevel,
  PERMISSIONS,
  type Permission,
  type PortalId,
} from './permissions';

/** One menu item. */
export interface NavEntry {
  label: string;
  icon: string;
  href: string;
  /**
   * Needed to see the menu item and to open the page and the pages below it: one code, or a list
   * of which any one is enough (a portal home opens for every code of its portal).
   */
  needs: Permission | readonly Permission[];
  /**
   * One of the four items the phone bottom bar shows for this portal (Design README, Layout:
   * "a bottom bar of 5 items"; the fifth is More). Chosen under standing authority, decision log
   * 2026-12-21, for owner review.
   */
  phone?: true;
}
/** One signed-in area and its menu. */
export interface Portal {
  id: PortalId;
  label: string;
  base: string;
  nav: NavEntry[];
}

// Seven menu items at most per portal (design system principle 4); four per portal carry `phone`.
/** Every portal and its menu, in the order a person with several is sent to them. */
export const PORTALS: Record<PortalId, Portal> = {
  student: {
    id: 'student',
    label: 'Student portal',
    base: '/app',
    nav: [
      { label: 'Home', icon: 'home', href: '/app', needs: 'sis.record.read_own', phone: true },
      {
        label: 'My courses',
        icon: 'book',
        href: '/app/courses',
        needs: 'sis.record.read_own',
        phone: true,
      },
      {
        label: 'Timetable',
        icon: 'task',
        href: '/app/timetable',
        needs: 'sis.record.read_own',
        phone: true,
      },
      {
        label: 'Grades',
        icon: 'chart',
        href: '/app/grades',
        needs: 'sis.record.read_own',
        phone: true,
      },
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
      { label: 'Home', icon: 'home', href: '/staff', needs: PERMISSIONS.staff, phone: true },
      {
        label: 'Grade moderation',
        icon: 'check',
        href: '/staff/moderation',
        needs: 'assessment.moderation.resolve',
        phone: true,
      },
      {
        label: 'Grade release',
        icon: 'chart',
        href: '/staff/release',
        needs: 'assessment.grade.release',
        phone: true,
      },
      {
        label: 'Student records',
        icon: 'book',
        href: '/staff/records',
        needs: 'sis.record.manage',
        phone: true,
      },
      { label: 'Appeals', icon: 'task', href: '/staff/appeals', needs: 'assessment.appeal.decide' },
      {
        label: 'Finance',
        icon: 'card',
        href: '/staff/finance',
        needs: ['finance.refund.request', 'finance.refund.approve'],
      },
      {
        label: 'Support desk',
        icon: 'help',
        href: '/staff/support',
        needs: 'services.ticket.manage',
      },
    ],
  },
  franchise: {
    id: 'franchise',
    label: 'Franchise portal',
    base: '/franchise',
    nav: [
      {
        label: 'Dashboard',
        icon: 'home',
        href: '/franchise',
        needs: 'franchise.dashboard.read',
        phone: true,
      },
      {
        label: 'Leads',
        icon: 'inbox',
        href: '/franchise/leads',
        needs: 'admissions.lead.manage',
        phone: true,
      },
      {
        label: 'Learning centres',
        icon: 'book',
        href: '/franchise/centres',
        needs: 'franchise.room.manage',
        phone: true,
      },
      { label: 'Staff', icon: 'task', href: '/franchise/staff', needs: 'core.membership.manage' },
      {
        label: 'Fees and royalties',
        icon: 'card',
        href: '/franchise/settlements',
        needs: 'finance.settlement.read',
        phone: true,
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
      {
        label: 'Overview',
        icon: 'home',
        href: '/hq',
        needs: PERMISSIONS.hq,
        phone: true,
      },
      {
        label: 'Franchise applications',
        icon: 'inbox',
        href: '/hq/applications',
        needs: 'franchise.application.decide',
        phone: true,
      },
      {
        label: 'Territories',
        icon: 'book',
        href: '/hq/territories',
        needs: 'franchise.territory.read',
      },
      {
        label: 'Contracts',
        icon: 'task',
        href: '/hq/contracts',
        needs: 'franchise.contract.read',
        phone: true,
      },
      {
        label: 'Settlements',
        icon: 'card',
        href: '/hq/settlements',
        needs: 'finance.settlement.approve',
        phone: true,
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

/** The codes of which any one opens a menu item. */
export const needsOf = (entry: NavEntry): readonly Permission[] =>
  typeof entry.needs === 'string' ? [entry.needs] : entry.needs;

/** True when the granted codes open the menu item. Deny by default: no match, no access. */
const opens = (entry: NavEntry, granted: Granted): boolean =>
  needsOf(entry).some((code) => granted.includes(code));

/** The menu items these permissions open. */
export const navFor = (portal: PortalId, granted: Granted): NavEntry[] =>
  PORTALS[portal].nav.filter((n) => opens(n, granted));

/** Menu items on the phone bottom bar; the fifth place is always More. */
export const PHONE_BAR_ITEMS = 4;

/**
 * Splits a permitted menu into the phone bottom bar and the More sheet (Design README, Layout:
 * "the side menu becomes a bottom bar of 5 items"). The bar takes the items marked `phone`, then
 * fills any place left from the rest of the menu, and keeps the menu's order. It only rearranges
 * the menu it is given, so it never shows an item the permissions do not open.
 */
export function phoneBarFor(menu: readonly NavEntry[]): { bar: NavEntry[]; more: NavEntry[] } {
  const chosen = [...menu.filter((n) => n.phone), ...menu.filter((n) => !n.phone)].slice(
    0,
    PHONE_BAR_ITEMS,
  );
  return {
    bar: menu.filter((n) => chosen.includes(n)),
    more: menu.filter((n) => !chosen.includes(n)),
  };
}

/** The top bar's Help, Notifications and Search pages of a portal, never another portal's. */
export const topBarLinksFor = (portal: PortalId) => {
  const base = PORTALS[portal].base;
  return { help: `${base}/help`, notifications: `${base}/notifications`, search: `${base}/search` };
};

// TODO(M1-37b): place by `tenantType` from GET /v1/me once each access entry carries it.
/**
 * True when the tenant may belong to the portal. `GET /v1/me` does not carry the tenant type yet
 * (docs/screen-data.md, open points), so a tenant of unknown type is placed by the level of its
 * codes: the franchise portal needs a code a franchise or centre role holds, and the staff and
 * headquarters portals need a code no such role holds. That only decides which menu shows; every
 * page and action is still checked by the API.
 */
const fitsPortal = (portal: PortalId, m: Membership): boolean => {
  const allowed = TENANTS[portal];
  if (allowed === null) return true;
  if (m.tenantType !== null) return allowed.includes(m.tenantType);
  return allowed.includes('hq')
    ? m.permissions.some((code) => !isFranchiseLevel(code))
    : m.permissions.some(isFranchiseLevel);
};

/** The memberships that open a portal: the right kind of tenant and at least one menu item. */
export const membershipsFor = (portal: PortalId, me: Me): Membership[] =>
  me.memberships.filter((m) => fitsPortal(portal, m) && navFor(portal, m.permissions).length > 0);

/** The portal a path belongs to. Focus pages such as exams count as the student portal. */
export const portalOfPath = (path: string): PortalId =>
  (Object.values(PORTALS).find((p) => under(path, p.base))?.id ?? 'student') as PortalId;

/** True when this person may apply and follow applications. */
export const canApply = (me: Me): boolean =>
  me.memberships.some((m) => m.permissions.includes(APPLY_PERMISSION));

// The applicant journey (task 40): register, apply, status, offer reply and appeal.
const isApplicantPath = (path: string) =>
  under(path, '/apply') ||
  under(path, '/offer') ||
  under(path, '/appeal') ||
  path === '/register' ||
  path === '/application-status';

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
  return match ? opens(match, granted) : true;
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
