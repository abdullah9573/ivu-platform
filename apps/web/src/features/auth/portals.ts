import { ownPlaceOf, type Me, type Membership, type TenantType } from './identity';
import {
  APPLY_PERMISSION,
  isFranchiseLevel,
  PERMISSIONS,
  type Permission,
  type PortalId,
} from './permissions';

/**
 * A count the side menu may show next to an item (07-franchise-and-hq pages 01 and 02,
 * 04-teacher-portal page 01). Each key has one data source in the shell (`useMenuCounts`); an
 * item whose source has no answer shows no number, so a count is never invented.
 */
export type MenuCount =
  | 'student.assignments'
  | 'staff.reviews'
  | 'staff.appeals'
  | 'staff.tickets'
  | 'franchise.leads'
  | 'franchise.support'
  | 'franchise.compliance'
  | 'hq.applications';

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
   * "a bottom bar of 5 items"; the fifth is More), as the phone screen designs show them
   * (08-phone-screens pages 01 and 04).
   */
  phone?: true;
  /** The shorter word the phone bar shows, as in the phone screen designs ("Courses", "Tasks"). */
  phoneLabel?: string;
  /**
   * Shown on the phone bar only, never in the side menu: the student's AI tutor is a phone tab in
   * 08-phone-screens page 01, and on a desktop it is reached from the home page's "Ask" box
   * (03-student-portal page 01, whose side menu has no tutor item).
   */
  phoneOnly?: true;
  /** Other pages this item is the current item for, such as Requests under Help and requests. */
  covers?: readonly string[];
  /** The count shown next to the label, when its data source answers. */
  count?: MenuCount;
  /** The staff menus the item belongs to (staff portal only); see `Portal.groups`. */
  groups?: readonly StaffMenu[];
  /**
   * The side menu's second section. The headquarters areas that have no screen design yet sit
   * there, below the eight items of 07-franchise-and-hq page 02, and so does the centre portal's
   * Fees and invoices, below the seven designed items.
   */
  section?: 'operations';
}
/** A page with no menu item of its own, still behind its own permission. */
export interface PageRule {
  href: string;
  /** Needed to open the page and the pages below it: one code, or a list of which any one is enough. */
  needs: Permission | readonly Permission[];
}
/** The three menus of the staff portal, as the screen designs split it (04, 05 and 06). */
export type StaffMenu = 'teacher' | 'registry' | 'office';

/** A menu of a portal that has several (the staff portal), and how its top bar reads. */
export interface MenuGroup {
  id: StaffMenu;
  /** The name under the university's name in the side menu. */
  label: string;
  /** The first word of the top bar's breadcrumb. */
  crumb: string;
  /** What the top bar's search box offers to find. */
  search: string;
}

/** One signed-in area and its menu. */
export interface Portal {
  id: PortalId;
  /** The name under the university's name in the side menu, as the screen designs write it. */
  label: string;
  base: string;
  /**
   * The first word of the top bar's breadcrumb, the person's context (the student's Home, the
   * HQ console). Left out where it comes from the session: the centre portal shows the centre's
   * name (07-franchise-and-hq page 01).
   */
  crumb?: string;
  /** What the top bar's search box offers to find (its placeholder and accessible name). */
  search: string;
  nav: NavEntry[];
  /**
   * The staff portal's three menus (owner decision 2026-12-22, menus). The side menu shows one at
   * a time, with a link to each other one the person may use.
   */
  groups?: readonly MenuGroup[];
  /**
   * Pages reached from another page rather than the menu, so the menu stays short (principle 4).
   * `canOpen` checks them like menu items, the most specific rule first; none of them is open by
   * default.
   */
  pages?: PageRule[];
  /**
   * Deny by default: a path that matches no menu item and no page rule opens only when it is one
   * of these, the portal's own search, help and notifications (ASVS V4.1.3). A portal without the
   * list falls back to portal access being enough; every portal has one today.
   */
  openPaths?: string[];
}

// The menus of the screen designs (Design/IVU portal UI design), in their order, with their
// words and icons (owner decision 2026-12-22, menus). A design item whose feature has no
// permission code in the role catalog yet is left out rather than given an invented code; the
// decision log lists them. Each portal's side menu shows seven items at most (principle 4), except
// the HQ console's eight of 07-franchise-and-hq page 02 (owner decision 2026-12-22).
/** Every portal and its menu, in the order a person with several is sent to them. */
export const PORTALS: Record<PortalId, Portal> = {
  student: {
    id: 'student',
    label: 'Student portal',
    base: '/app',
    crumb: 'Home',
    search: 'Search courses, lessons or help',
    // 01-overview-and-personas page 03 and 03-student-portal page 01; the phone bar of
    // 08-phone-screens page 01 (Home, Courses, Tutor, Tasks, More).
    nav: [
      { label: 'Home', icon: 'home', href: '/app', needs: 'sis.record.read_own', phone: true },
      {
        label: 'Timetable',
        icon: 'calendar',
        href: '/app/timetable',
        needs: 'sis.record.read_own',
      },
      {
        label: 'My courses',
        icon: 'book',
        href: '/app/courses',
        needs: 'sis.record.read_own',
        phone: true,
        phoneLabel: 'Courses',
      },
      {
        label: 'Ask your AI tutor',
        icon: 'ai',
        href: '/app/tutor',
        needs: 'sis.record.read_own',
        phone: true,
        phoneLabel: 'Tutor',
        phoneOnly: true,
      },
      {
        label: 'Assignments',
        icon: 'task',
        href: '/app/assignments',
        needs: 'sis.record.read_own',
        phone: true,
        phoneLabel: 'Tasks',
        count: 'student.assignments',
      },
      { label: 'Grades', icon: 'chart', href: '/app/grades', needs: 'sis.record.read_own' },
      { label: 'Fees and payments', icon: 'card', href: '/app/fees', needs: 'sis.record.read_own' },
      {
        label: 'Help and requests',
        icon: 'help',
        href: '/app/help',
        needs: 'sis.record.read_own',
      },
    ],
    // Reached from the home page, the top bar's person menu and the fee and enrolment screens.
    pages: [
      { href: '/app/enrolment', needs: 'sis.record.read_own' },
      { href: '/app/holds', needs: 'sis.record.read_own' },
      { href: '/app/profile', needs: 'sis.record.read_own' },
      { href: '/app/programme', needs: 'sis.record.read_own' },
    ],
    openPaths: ['/app/search', '/app/notifications'],
  },
  staff: {
    id: 'staff',
    label: 'Staff portal',
    base: '/staff',
    search: 'Search',
    groups: [
      // 04-teacher-portal page 01: the top bar reads "Home".
      {
        id: 'teacher',
        label: 'Teacher portal',
        crumb: 'Home',
        search: 'Search students or courses',
      },
      // 05-registry-and-exam-board page 01: "Registry / Results release".
      { id: 'registry', label: 'Registry and exam board', crumb: 'Registry', search: 'Search' },
      // 06-staff-portal page 01.
      {
        id: 'office',
        label: 'Staff portal',
        crumb: 'Staff portal',
        search: 'Search applicants by name or ID',
      },
    ],
    // Not in the menu yet: Question bank and AI professors (teacher), Exam timetable and Academic
    // quality (registry), People and purchasing (office). Task 64 added their later-phase read codes
    // (docs/screen-data.md); the frontend track adds the items.
    // Users and roles (office) is the HQ console's People and access, laid out as 06-staff-portal
    // page 03, so it is not repeated here.
    nav: [
      {
        label: 'Home',
        icon: 'home',
        href: '/staff',
        needs: [...PERMISSIONS.staff, 'assessment.grade.propose', 'curriculum.version.review'],
        phone: true,
        groups: ['teacher'],
      },
      {
        label: 'Reviews to do',
        icon: 'check',
        href: '/staff/moderation',
        needs: 'assessment.moderation.resolve',
        phone: true,
        phoneLabel: 'Reviews',
        count: 'staff.reviews',
        groups: ['teacher'],
      },
      {
        label: 'Appeals',
        icon: 'flag',
        href: '/staff/appeals',
        // Later-phase (Phase 3): the read code opens it with sample data; deciding stays locked.
        needs: ['assessment.appeal.read', 'assessment.appeal.decide'],
        phone: true,
        count: 'staff.appeals',
        groups: ['teacher'],
      },
      {
        // Not built yet: a short page says so. The `marker` role proposes marks.
        label: 'My courses',
        icon: 'book',
        href: '/staff/courses',
        needs: 'assessment.grade.propose',
        phone: true,
        phoneLabel: 'Courses',
        groups: ['teacher'],
      },
      {
        label: 'Results release',
        icon: 'check',
        href: '/staff/release',
        needs: 'assessment.grade.release',
        phone: true,
        groups: ['registry'],
      },
      {
        // Not built yet (05-registry-and-exam-board page 02).
        label: 'Awards',
        icon: 'award',
        href: '/staff/awards',
        needs: ['credentials.award.approve', 'credentials.credential.issue'],
        phone: true,
        groups: ['registry'],
      },
      {
        // Not built yet (05-registry-and-exam-board page 03): the academic reviewer reviews
        // programme versions and the academic board approves them.
        label: 'Curriculum',
        icon: 'layers',
        href: '/staff/curriculum',
        needs: ['curriculum.version.review', 'curriculum.version.approve'],
        phone: true,
        groups: ['registry'],
      },
      {
        // Not built yet (06-staff-portal page 01): HQ admissions decisions stay in the HQ
        // console; the equivalence check of the design's first applicant has its own role.
        label: 'Applications',
        icon: 'task',
        href: '/staff/applications',
        needs: 'admissions.equivalence.decide',
        phone: true,
        groups: ['office'],
      },
      {
        label: 'Student records',
        icon: 'people',
        href: '/staff/records',
        needs: 'sis.record.manage',
        phone: true,
        phoneLabel: 'Records',
        groups: ['office'],
      },
      {
        label: 'Finance',
        icon: 'card',
        href: '/staff/finance',
        needs: ['finance.refund.request', 'finance.refund.approve'],
        phone: true,
        groups: ['office'],
      },
      {
        // Not built yet (06-staff-portal page 05).
        label: 'Website',
        icon: 'globe',
        href: '/staff/website',
        needs: ['cms.content.edit', 'cms.content.publish'],
        groups: ['office'],
      },
      {
        // Not in the design's menu, kept so the support team keeps its way to its queue.
        label: 'Support desk',
        icon: 'inbox',
        href: '/staff/support',
        needs: 'services.ticket.manage',
        count: 'staff.tickets',
        groups: ['office'],
      },
      {
        label: 'Help and support',
        icon: 'help',
        href: '/staff/help',
        phoneLabel: 'Help',
        needs: [
          ...PERMISSIONS.staff,
          'assessment.grade.propose',
          'curriculum.version.review',
          'curriculum.version.approve',
          'credentials.award.approve',
          'credentials.credential.issue',
          'admissions.equivalence.decide',
          'cms.content.edit',
          'cms.content.publish',
        ],
        groups: ['teacher', 'registry', 'office'],
      },
    ],
    pages: [{ href: '/staff/letters', needs: ['sis.letter.request', 'sis.letter.approve'] }],
    // Deny by default (ASVS V4.1.3; security review of the shell design pass): a staff page with no
    // menu item or page rule stays closed, except the portal's own search, help and notifications.
    openPaths: ['/staff/search', '/staff/help', '/staff/notifications'],
  },
  franchise: {
    id: 'franchise',
    // The screen designs call it the centre portal (Design/IVU portal UI design, 07).
    label: 'Centre portal',
    base: '/franchise',
    search: 'Search leads or students',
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
        icon: 'people',
        href: '/franchise/leads',
        needs: 'admissions.lead.manage',
        phone: true,
        count: 'franchise.leads',
      },
      {
        // Later-phase (Phase 4, OPS-04), but the catalog role `centre_manager` holds only centre
        // codes, so this is its way into the portal.
        label: 'Centre and rooms',
        icon: 'building',
        href: '/franchise/centres',
        needs: 'franchise.room.manage',
        phone: true,
      },
      {
        label: 'Staff',
        icon: 'people',
        href: '/franchise/staff',
        needs: 'core.membership.manage',
        phone: true,
      },
      {
        // Later-phase (OPS-09). The read code of task 64.
        label: 'Support cases',
        icon: 'help',
        href: '/franchise/support',
        needs: 'services.ticket.read',
        count: 'franchise.support',
      },
      {
        // Later-phase (HEF-08). The catalog role `invigilator` holds this code (OPS-08:
        // centres facilitate exams but never change results).
        label: 'Exam sessions',
        icon: 'seat',
        href: '/franchise/exams',
        needs: 'assessment.session.open',
      },
      {
        label: 'Compliance',
        icon: 'shield',
        href: '/franchise/quality',
        // Later-phase (Phase 4): the read code opens it; responding stays locked (task 64).
        needs: ['franchise.audit.read', 'franchise.audit.respond'],
        count: 'franchise.compliance',
      },
      {
        // Not in the 07 menu design: the catalog role `finance_officer` holds only finance codes,
        // so this is its way into the portal (live-test fix 2026-12-26). Like the HQ areas with no
        // screen design, it sits in the second section, below the seven designed items. Royalty
        // statements and settlements (CEN-13) come later; the page lists the real invoices.
        label: 'Fees and invoices',
        icon: 'card',
        href: '/franchise/finance',
        needs: 'finance.invoice.read',
        section: 'operations',
      },
    ],
    // Pages reached from another page, each behind its own code: applications from the
    // Leads and students tabs (Q-16), settlements from the dashboard statement, transfers from
    // the Students tab.
    pages: [
      { href: '/franchise/applications', needs: 'admissions.application.review' },
      { href: '/franchise/settlements', needs: 'finance.settlement.read' },
      { href: '/franchise/transfers', needs: 'sis.transfer.accept' },
      // Centre staff report a safeguarding concern with the catalog code of task 45; the case
      // itself stays with the HQ safeguarding roles (OPS-09, REG-04).
      { href: '/franchise/quality/safeguarding', needs: 'safeguarding.report.create' },
    ],
    openPaths: ['/franchise/search', '/franchise/help', '/franchise/notifications'],
  },
  hq: {
    id: 'hq',
    // The screen designs call it the HQ console (07-franchise-and-hq page 02).
    label: 'HQ console',
    base: '/hq',
    crumb: 'HQ console',
    search: 'Search centres, agents or countries',
    // The eight items of 07-franchise-and-hq page 02 in their order, then the HQ operations areas
    // of task 43 (decision log 2026-12-21), which have no screen design, in a second section.
    // AI agents is not in the menu yet; task 64 added its read code `ai.agent.read`.
    nav: [
      {
        label: 'Network',
        icon: 'globe',
        href: '/hq',
        needs: PERMISSIONS.hq,
        phone: true,
      },
      {
        label: 'Territories',
        icon: 'tree',
        href: '/hq/territories',
        // Territory rights are read through the agreement routes of task 20 (task 64). The HQ
        // network admin (`core.tenant.create`, an HQ-only code) opens the HQ portal here, on the
        // tenant tree it manages (screen plan HQ-02; decision log 2026-12-26).
        needs: ['franchise.agreement.approve', 'core.tenant.create'],
      },
      {
        // The franchise pipeline starts with the applications (07-franchise-and-hq page 07);
        // the lifecycle page of page 15 is not built yet.
        label: 'Franchises',
        icon: 'folder',
        href: '/hq/applications',
        needs: 'franchise.application.decide',
        phone: true,
        count: 'hq.applications',
      },
      {
        label: 'Country launches',
        icon: 'flag',
        href: '/hq/authorizations',
        // Read only: authorizations change only through owner-approved reference data (task 16).
        needs: 'compliance.authorization.read',
      },
      {
        label: 'Royalties',
        icon: 'card',
        href: '/hq/settlements',
        // Later-phase (Phase 2): the read code opens it; approving stays locked (task 64).
        needs: ['finance.settlement.read', 'finance.settlement.approve'],
      },
      {
        // Not built yet (07-franchise-and-hq page 16): publishing public claims (OPS-10).
        label: 'Brand and claims',
        icon: 'megaphone',
        href: '/hq/brand',
        needs: 'cms.content.publish',
      },
      {
        label: 'Security',
        icon: 'shield',
        href: '/hq/security',
        needs: [
          'audit.event.read',
          'core.access_review.read',
          'privacy.dsr.manage',
          'privacy.legal_hold.manage',
          'safeguarding.case.handle',
          'safeguarding.case.assign',
        ],
      },
      {
        label: 'Contracts',
        icon: 'task',
        href: '/hq/contracts',
        // Agreements are read through the routes of task 20, which check this code (task 64).
        needs: 'franchise.agreement.approve',
        section: 'operations',
      },
      {
        label: 'People and access',
        icon: 'people',
        href: '/hq/people',
        needs: [
          'core.membership.manage',
          'core.role_grant.manage',
          'core.person.offboard',
          'core.privileged_removal.read',
          'core.privileged_removal.approve',
        ],
        phone: true,
        section: 'operations',
      },
      {
        label: 'Admissions',
        icon: 'inbox',
        href: '/hq/admissions',
        needs: ['admissions.eligibility_exception.decide', 'admissions.duplicate_person.review'],
        section: 'operations',
      },
      {
        label: 'Programmes and intakes',
        icon: 'book',
        href: '/hq/catalog',
        needs: [
          'sis.intake.manage',
          'admissions.catalog_entry.manage',
          'compliance.authorization.read',
        ],
        section: 'operations',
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
        section: 'operations',
      },
    ],
    pages: [
      // Later-phase (Phases 2 and 4): quality reports open it; closing a finding stays locked.
      { href: '/hq/quality', needs: ['quality.report.read', 'franchise.audit.close'] },
      { href: '/hq/people/staff', needs: ['core.membership.manage', 'core.person.offboard'] },
      { href: '/hq/people/grants', needs: 'core.role_grant.manage' },
      // Task 4: reads need core.privileged_removal.read (requesters, their own) or .approve.
      {
        href: '/hq/people/removals',
        needs: ['core.privileged_removal.read', 'core.privileged_removal.approve'],
      },
      { href: '/hq/admissions/exceptions', needs: 'admissions.eligibility_exception.decide' },
      { href: '/hq/admissions/duplicates', needs: 'admissions.duplicate_person.review' },
      // The page first reads the eligibility, which needs the exception officer's code; recording
      // a check needs `admissions.identity.confirm` too, checked on the page.
      { href: '/hq/admissions/identity', needs: 'admissions.eligibility_exception.decide' },
      {
        href: '/hq/finance/fees',
        needs: ['finance.fee_schedule.approve', 'finance.invoice.issue'],
      },
      { href: '/hq/finance/reconciliation', needs: 'finance.reconciliation.manage' },
      {
        href: '/hq/contracts/renewals',
        needs: [
          'franchise.renewal.manage',
          'franchise.exit.approve',
          'core.tenant.offboard',
          'core.offboarding.review',
        ],
      },
    ],
    // Deny by default, as in the staff and centre portals.
    openPaths: ['/hq/search', '/hq/help', '/hq/notifications'],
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

/** The side menu of a permitted menu: every item but the phone-only ones. */
export const sideMenuOf = (menu: readonly NavEntry[]): NavEntry[] =>
  menu.filter((n) => !n.phoneOnly);

/** True when a menu item is the current page: a portal home only matches itself. */
export const isCurrentItem = (n: NavEntry, portal: Portal, path: string): boolean =>
  n.href === portal.base
    ? path === portal.base
    : [n.href, ...(n.covers ?? [])].some((href) => under(path, href));

/** An item of exactly one staff menu: the items that decide which menus a person may use. */
const ownItemOf = (n: NavEntry, portal: Portal, group: StaffMenu): boolean =>
  n.href !== portal.base && n.groups?.length === 1 && n.groups[0] === group;

/** What the shell shows for one page: the menu, its name, and the person's other menus. */
export interface ActiveMenu {
  /** The permitted items of the menu shown, phone-only ones included. */
  menu: NavEntry[];
  /** The menu shown, in a portal with several; undefined in the others. */
  group?: MenuGroup;
  /** The person's other menus, each with the first page it opens. */
  others: { group: MenuGroup; href: string }[];
}

/**
 * The menu to show on a page. A portal with one menu shows it whole. The staff portal shows the
 * one of its three menus (teacher, registry, office) that holds the current page, otherwise the
 * person's first; a menu counts for a person only when they hold an item of its own, besides the
 * portal home and the items all three share. It only picks among the items the permissions open.
 */
export function activeMenuFor(portalId: PortalId, granted: Granted, path: string): ActiveMenu {
  const portal = PORTALS[portalId];
  const menu = navFor(portalId, granted);
  const groups = (portal.groups ?? []).filter((g) => menu.some((n) => ownItemOf(n, portal, g.id)));
  if (groups.length === 0) return { menu, others: [] };
  const holds = (g: MenuGroup) => menu.filter((n) => n.groups?.includes(g.id));
  const group =
    groups.find((g) =>
      holds(g).some((n) => n.groups?.length === 1 && isCurrentItem(n, portal, path)),
    ) ?? groups[0];
  const others = groups
    .filter((g) => g !== group)
    .map((g) => ({ group: g, href: menu.find((n) => ownItemOf(n, portal, g.id))?.href ?? '' }));
  return { menu: group ? holds(group) : menu, group, others };
}

/**
 * The first page of the menu a person sees on the portal home, so they land on a page that is in
 * their side menu (a registrar lands on Results release, not on the teacher home).
 */
export const firstPageOf = (portal: PortalId, granted: Granted): string | undefined =>
  sideMenuOf(activeMenuFor(portal, granted, PORTALS[portal].base).menu)[0]?.href;

/** The top bar's Help, Notifications and Search pages of a portal, never another portal's. */
export const topBarLinksFor = (portal: PortalId) => {
  const base = PORTALS[portal].base;
  return { help: `${base}/help`, notifications: `${base}/notifications`, search: `${base}/search` };
};

/**
 * True when the tenant may belong to the portal, by its type from `GET /v1/me`. An older answer
 * without the type places the tenant by the level of its codes: the franchise portal needs a code a
 * franchise or centre role holds, and the staff and headquarters portals need a code no such role
 * holds. That only decides which menu shows; every page and action is still checked by the API.
 */
const fitsPortal = (portal: PortalId, m: Membership): boolean => {
  const allowed = TENANTS[portal];
  if (allowed === null) return true;
  if (m.tenantType !== null) return allowed.includes(m.tenantType);
  // Every code of a franchise or centre role is franchise-level (a test compares the catalog), so a
  // tenant of unknown type with any other code is HQ's: an HQ finance role, which also holds
  // franchise-level finance codes, never gets a centre portal (live-test fix 2026-12-26).
  return allowed.includes('hq')
    ? m.permissions.some((code) => !isFranchiseLevel(code))
    : m.permissions.length > 0 && m.permissions.every(isFranchiseLevel);
};

/** The memberships that open a portal: the right kind of tenant and at least one menu item. */
export const membershipsFor = (portal: PortalId, me: Me): Membership[] =>
  [...me.memberships, ...(portal === 'student' ? ownPlaceOf(me) : [])].filter(
    (m) => fitsPortal(portal, m) && navFor(portal, m.permissions).length > 0,
  );

/** The portal a path belongs to. Focus pages such as exams count as the student portal. */
export const portalOfPath = (path: string): PortalId =>
  (Object.values(PORTALS).find((p) => under(path, p.base))?.id ?? 'student') as PortalId;

/** True when this person may apply and follow applications. */
export const canApply = (me: Me): boolean =>
  [...me.memberships, ...ownPlaceOf(me)].some((m) => m.permissions.includes(APPLY_PERMISSION));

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
    if (membership) return firstPageOf(portal.id, membership.permissions) ?? '/';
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
