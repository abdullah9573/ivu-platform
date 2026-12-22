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
/** A page with no menu item of its own, still behind its own permission. */
export interface PageRule {
  href: string;
  /** Needed to open the page and the pages below it: one code, or a list of which any one is enough. */
  needs: Permission | readonly Permission[];
}
/** One signed-in area and its menu. */
export interface Portal {
  id: PortalId;
  label: string;
  base: string;
  nav: NavEntry[];
  /**
   * Pages reached from another page rather than the menu, so the menu keeps seven items
   * (principle 4). `canOpen` checks them like menu items, the most specific rule first; none of
   * them is open by default.
   */
  pages?: PageRule[];
  /**
   * Deny by default: a path that matches no menu item and no page rule opens only when it is one
   * of these, the portal's own search, help and notifications (ASVS V4.1.3). Portals without the
   * list keep the earlier rule (portal access is enough). TODO(M1-37): deny by default everywhere.
   */
  openPaths?: string[];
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
    // The screen designs call it the centre portal (Design/IVU portal UI design, 07).
    label: 'Centre portal',
    base: '/franchise',
    // The menu of the screen designs, in their order (07, pages 01, 04, 06, 10, 11). Each item
    // keeps its own code; a page whose feature is not built shows as later-phase.
    nav: [
      {
        label: 'Dashboard',
        icon: 'home',
        href: '/franchise',
        needs: 'franchise.dashboard.read',
        phone: true,
      },
      {
        label: 'Leads and students',
        icon: 'inbox',
        href: '/franchise/leads',
        needs: 'admissions.lead.manage',
        phone: true,
      },
      {
        // Later-phase (Phase 4, OPS-04), but the catalog role `centre_manager` holds only centre
        // codes, so this is its way into the portal.
        label: 'Centre and rooms',
        icon: 'book',
        href: '/franchise/centres',
        needs: 'franchise.room.manage',
        phone: true,
      },
      {
        label: 'Staff',
        icon: 'check',
        href: '/franchise/staff',
        needs: 'core.membership.manage',
        phone: true,
      },
      {
        // Later-phase (OPS-09). A read code proposed for task 64.
        label: 'Support cases',
        icon: 'help',
        href: '/franchise/support',
        needs: 'support.case.read',
      },
      {
        // Later-phase (HEF-08). The catalog role `invigilator` holds this code (OPS-08:
        // centres facilitate exams but never change results).
        label: 'Exam sessions',
        icon: 'task',
        href: '/franchise/exams',
        needs: 'assessment.session.open',
      },
      {
        label: 'Compliance',
        icon: 'chart',
        href: '/franchise/quality',
        needs: 'franchise.audit.respond',
      },
    ],
    // Pages reached from another page, each behind its own code: applications from the
    // Leads and students tabs (Q-16), settlements from the dashboard statement, transfers from
    // the Students tab.
    pages: [
      { href: '/franchise/applications', needs: 'admissions.application.review' },
      { href: '/franchise/settlements', needs: 'finance.settlement.read' },
      { href: '/franchise/transfers', needs: 'sis.transfer.accept' },
    ],
    openPaths: ['/franchise/search', '/franchise/help', '/franchise/notifications'],
  },
  hq: {
    id: 'hq',
    label: 'Headquarters',
    base: '/hq',
    // Task 43 (decision log 2026-12-21): the network items keep their pages, and the menu gains
    // the operations areas, each a short hub page; territories, country approvals, settlements
    // and quality move under the hubs and the overview, so the menu keeps seven items.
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
        label: 'Contracts',
        icon: 'task',
        href: '/hq/contracts',
        needs: 'franchise.contract.read',
      },
      {
        label: 'People and access',
        icon: 'check',
        href: '/hq/people',
        needs: [
          'core.membership.manage',
          'core.role_grant.manage',
          'core.person.offboard',
          'core.privileged_removal.read',
          'core.privileged_removal.approve',
        ],
        phone: true,
      },
      {
        label: 'Admissions',
        icon: 'inbox',
        href: '/hq/admissions',
        needs: ['admissions.eligibility_exception.decide', 'admissions.duplicate_person.review'],
      },
      {
        label: 'Programmes and intakes',
        icon: 'book',
        href: '/hq/catalog',
        needs: [
          'sis.intake.manage',
          'admissions.catalog_entry.manage',
          'curriculum.authorization.manage',
        ],
      },
      {
        label: 'Finance',
        icon: 'card',
        href: '/hq/finance',
        needs: [
          'finance.fee_schedule.approve',
          'finance.invoice.issue',
          'finance.reconciliation.manage',
          'finance.settlement.approve',
        ],
        phone: true,
      },
    ],
    pages: [
      { href: '/hq/territories', needs: 'franchise.territory.read' },
      { href: '/hq/quality', needs: 'franchise.audit.close' },
      { href: '/hq/authorizations', needs: 'curriculum.authorization.manage' },
      { href: '/hq/settlements', needs: 'finance.settlement.approve' },
      { href: '/hq/people/staff', needs: ['core.membership.manage', 'core.person.offboard'] },
      { href: '/hq/people/grants', needs: 'core.role_grant.manage' },
      // Task 4: reads need core.privileged_removal.read (requesters, their own) or .approve.
      {
        href: '/hq/people/removals',
        needs: ['core.privileged_removal.read', 'core.privileged_removal.approve'],
      },
      { href: '/hq/admissions/exceptions', needs: 'admissions.eligibility_exception.decide' },
      { href: '/hq/admissions/duplicates', needs: 'admissions.duplicate_person.review' },
      {
        href: '/hq/finance/fees',
        needs: ['finance.fee_schedule.approve', 'finance.invoice.issue'],
      },
      { href: '/hq/finance/reconciliation', needs: 'finance.reconciliation.manage' },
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
export const needsOf = (entry: NavEntry | PageRule): readonly Permission[] =>
  typeof entry.needs === 'string' ? [entry.needs] : entry.needs;

/** True when the granted codes open the menu item or page. Deny by default: no match, no access. */
const opens = (entry: NavEntry | PageRule, granted: Granted): boolean =>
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

/**
 * The most specific menu item or page rule decides. A page with neither needs only portal access,
 * except in a portal with `openPaths`, where it is closed unless listed.
 */
export const canOpen = (path: string, portal: PortalId, granted: Granted): boolean => {
  if (navFor(portal, granted).length === 0) return false;
  // A portal home only matches itself; every other item also covers the pages below it.
  const match = [...PORTALS[portal].nav, ...(PORTALS[portal].pages ?? [])]
    .filter((n) => (n.href === PORTALS[portal].base ? path === n.href : under(path, n.href)))
    .sort((a, b) => b.href.length - a.href.length)[0];
  if (match) return opens(match, granted);
  const open = PORTALS[portal].openPaths;
  return open ? open.includes(path) : true;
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
