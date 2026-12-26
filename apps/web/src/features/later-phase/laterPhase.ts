import { USE_MOCKS } from '@/lib/mode';

/**
 * Pages whose feature is not built in the pilot (owner decisions 4, 8 and 9 of 2026-12-20, with
 * the lead's safety conditions). They stay visible, but they never show invented records next to
 * real ones and never offer an action that would reach the real API:
 *
 * - `sample`: a staff, franchise or headquarters page.
 * - `personal`: a page in a person's own space, where invented records could be taken for the
 *   person's real record.
 * - `public`: a public page. It never shows invented records, not even in mock mode.
 *
 * Outside mock mode the staff and headquarters `sample` pages show static sample content from
 * `samples.ts` under the banner, with every action locked, and call no API (task 43, milestone
 * Decisions 22, 23 and 48). Every other later-phase page shows an empty state and loads nothing.
 * TODO(M1-41): show static sample content with locked actions on the franchise `sample` pages
 * outside mock mode.
 *
 * This is a convenience for the screens. The API is the real check: it refuses what a caller may
 * not do, whatever the browser shows.
 */
export type LaterPhaseKind = 'sample' | 'personal' | 'public';

/** One later-phase page, matched by path prefix. */
export interface LaterPhasePage {
  prefix: string;
  kind: LaterPhaseKind;
}

/**
 * The registry is opt-in: only the pages listed here are gated, and an unlisted page renders as a
 * pilot page. Every page whose feature is not built must be added here when it is created, and a
 * later-phase widget on a pilot page must check `showLaterPhaseData()` itself.
 */
export const LATER_PHASE_PAGES: readonly LaterPhasePage[] = [
  // Staff, franchise and headquarters: assessment, refunds, settlements, the help desk and
  // quality audits come after the pilot.
  { prefix: '/staff/moderation', kind: 'sample' },
  { prefix: '/staff/release', kind: 'sample' },
  { prefix: '/staff/appeals', kind: 'sample' },
  { prefix: '/staff/finance', kind: 'sample' },
  { prefix: '/staff/support', kind: 'sample' },
  { prefix: '/franchise/settlements', kind: 'sample' },
  { prefix: '/franchise/quality', kind: 'sample' },
  // Learning centres, rooms and brand assets come in Phase 4 (OPS-04, OPS-10).
  { prefix: '/franchise/centres', kind: 'sample' },
  // Support cases and exam sessions of the centre portal (OPS-09, HEF-08) come later too.
  { prefix: '/franchise/support', kind: 'sample' },
  { prefix: '/franchise/exams', kind: 'sample' },
  { prefix: '/hq/settlements', kind: 'sample' },
  { prefix: '/hq/quality', kind: 'sample' },
  // A country launch (07-franchise-and-hq page 05): more countries come in Phase 3 (Decisions 19);
  // the pilot's authorizations are reviewed reference data (Decisions 8).
  { prefix: '/hq/authorizations', kind: 'sample' },
  // The student's own space: learning, grades, requests and the AI tutor.
  { prefix: '/app/courses', kind: 'personal' },
  { prefix: '/app/timetable', kind: 'personal' },
  { prefix: '/app/grades', kind: 'personal' },
  { prefix: '/app/requests', kind: 'personal' },
  { prefix: '/app/tutor', kind: 'personal' },
  { prefix: '/exam', kind: 'personal' },
  { prefix: '/live', kind: 'personal' },
  // Public: certificate checks come with credentials.
  { prefix: '/verify', kind: 'public' },
  // The verified centre directory comes with learning centres in Phase 4 (FMS-04, OPS-04; owner
  // decision 2026-12-20). No public route lists centres yet.
  { prefix: '/centres', kind: 'public' },
];

/**
 * Pages that never show sample data and stay permission-gated, even under a later-phase prefix:
 * the privacy and safeguarding screens (Milestone 1 task 47).
 */
export const NEVER_SAMPLE: readonly string[] = ['/franchise/quality/safeguarding'];

const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The later-phase entry for a path, or undefined when the rule does not cover it. */
export function laterPhaseOf(pathname: string): LaterPhasePage | undefined {
  if (NEVER_SAMPLE.some((p) => under(pathname, p))) return undefined;
  return LATER_PHASE_PAGES.find((p) => under(pathname, p.prefix));
}

/**
 * Whether a later-phase widget on a pilot page (for example the grade average on the student home)
 * may load and show its data. Only in mock mode, where every record is invented.
 */
export const showLaterPhaseData = (mocks: boolean = USE_MOCKS): boolean => mocks;

/**
 * True for a later-phase page that shows static sample content with locked actions outside mock
 * mode: a staff or headquarters `sample` page (task 43, Decisions 48). Never a public page and
 * never a person's own record page (Decisions 25).
 */
export function staticSampleOutsideMocks(pathname: string): boolean {
  const page = laterPhaseOf(pathname);
  return page?.kind === 'sample' && (under(pathname, '/staff') || under(pathname, '/hq'));
}

/**
 * Whether a page's actions are locked: a later-phase franchise page is read-only for the roles
 * that will use it until its feature is built (Decisions 22, Milestone 1 task 41). The mock server
 * refuses the same commands, as the real API will.
 * TODO(M1-37): lock the staff and headquarters later-phase pages the same way.
 */
export const actionsLocked = (pathname: string): boolean =>
  under(pathname, '/franchise') && laterPhaseOf(pathname)?.kind === 'sample';

/** The banner title, word for word as decided. */
export const SAMPLE_DATA_TITLE = 'Sample data — this feature is coming';
