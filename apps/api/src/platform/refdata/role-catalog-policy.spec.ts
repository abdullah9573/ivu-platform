import { PERMISSION_REGISTRY } from '../authz/guard/permission-registry.js';
import { loadRefdata } from './refdata-files.js';
import type { RefdataSet } from './refdata-schemas.js';

// Separation-of-duties and least-privilege rules of the committed role
// catalog (Milestone 1 task 65; SEC-02; AI-TEACH-08; CMS-FIN-03; OPS-09;
// CMS-SVC-02; TEN-05; TEN-09; owner decisions 2026-12-19 and 2026-12-21).
// The catalog is sensitive reference data: these tests guard the rules the
// owner approves on each role-catalog pull request, so a later change that
// breaks one fails CI before review.

type Catalog = RefdataSet['roleCatalog'];
type Role = Catalog['roles'][number];

let catalog: Catalog;

beforeAll(async () => {
  catalog = (await loadRefdata()).set.roleCatalog;
});

const role = (code: string): Role => {
  const found = catalog.roles.find((entry) => entry.code === code);
  if (found === undefined) throw new Error(`no role ${code}`);
  return found;
};
const holders = (permission: string): string[] =>
  catalog.roles
    .filter((entry) => entry.permissions.includes(permission))
    .map((entry) => entry.code)
    .sort();
const conflictsOf = (code: string): string[] =>
  catalog.conflicts
    .filter((conflict) => conflict.roles.includes(code))
    .map((conflict) => conflict.roles.find((other) => other !== code)!)
    .sort();
const inConflict = (a: string, b: string): boolean =>
  catalog.conflicts.some(
    (conflict) => conflict.roles.includes(a) && conflict.roles.includes(b) && a !== b,
  );
/** Roles a franchise or centre tenant can hold (the database matches level to tenant type). */
const franchiseLevel = (): Role[] =>
  catalog.roles.filter(
    (entry) => entry.scopeLevel === 'franchise' || entry.scopeLevel === 'centre',
  );
/** Roles held outside HQ: franchise, centre and self (student, applicant) roles. */
const outsideHq = (): Role[] => catalog.roles.filter((entry) => entry.scopeLevel !== 'hq');
/** HQ privileged roles: their holders come from the bootstrap runbook (DM-5). */
const hqPrivileged = (): Role[] =>
  catalog.roles.filter((entry) => entry.scopeLevel === 'hq' && entry.isPrivileged);

/**
 * The assessment codes any tutor role holds (AI-TEACH-08: the tutoring agent
 * never acts as assessor). Exported shape kept local: the test runs it on the
 * committed catalog and on a changed copy, so it can fail.
 */
const assessorCodesOfTutors = (roles: readonly Role[]): string[] =>
  roles
    .filter((entry) => /tutor/.test(entry.code))
    .flatMap((entry) =>
      entry.permissions
        .filter((code) => code.startsWith('assessment.'))
        .map((code) => `${entry.code}:${code}`),
    );

/**
 * HQ roles that see case content or complaints about a franchise (OPS-09,
 * CMS-SVC-02): their holders hold no franchise or centre role anywhere.
 */
const CASE_ROLES = [
  'safeguarding_officer',
  'safeguarding_lead',
  'support_specialist',
  'hq_support_agent',
];

/** The franchise staff roles task 65 names for reports and tickets. */
const FRANCHISE_STAFF = ['centre_manager', 'counsellor', 'franchise_admin', 'invigilator'];

describe('role catalog: separation of duties (task 65, SEC-02)', () => {
  // Each pair is a two-person action: the code that starts it and the code
  // that decides it. A role never holds both, and every role holding the
  // first conflicts with every role holding the second, so one person can
  // never hold both sides (the routes also refuse approver = requester).
  it.each([
    ['finance.refund.request', 'finance.refund.approve', 'CMS-FIN-03'],
    ['finance.invoice.issue', 'finance.refund.approve', 'CMS-FIN-03'],
    ['safeguarding.case.assign', 'safeguarding.case.handle', 'OPS-09'],
    ['core.tenant.offboard', 'core.offboarding.review', 'TEN-09'],
    ['franchise.due_diligence.record', 'franchise.application.decide', 'FMS-05'],
    ['assessment.grade.propose', 'assessment.moderation.resolve', 'LMS-EXAM-06'],
    // Submitting teach-out funding evidence and checking it (Decisions 37,
    // owner decision 2026-12-23: HQ finance checks).
    ['franchise.lifecycle.activate', 'franchise.funding.check', 'HEF-12'],
  ])('keeps %s and %s with different people (%s)', (start, decide) => {
    const starters = holders(start);
    const deciders = holders(decide);
    expect(starters.length).toBeGreaterThan(0);
    expect(deciders.length).toBeGreaterThan(0);
    const unguarded = starters.flatMap((a) =>
      deciders.filter((b) => a === b || !inConflict(a, b)).map((b) => `${a}+${b}`),
    );
    expect(unguarded).toEqual([]);
  });

  // Exports: the requesting roles of today (tenant offboarding, report
  // exports) conflict with the second approver's roles; tasks 52, 57 and 66
  // also refuse approver = requester per export (TEN-05, TEN-09).
  it.each([
    ['core.tenant.offboard', 'core.data_export.approve'],
    ['finance.report.export', 'core.data_export.approve'],
  ])('keeps %s and %s with different people (TEN-05, TEN-09)', (start, decide) => {
    const unguarded = holders(start).flatMap((a) =>
      holders(decide)
        .filter((b) => a === b || !inConflict(a, b))
        .map((b) => `${a}+${b}`),
    );
    expect(unguarded).toEqual([]);
  });

  it('gives a tutor role no assessor permission (AI-TEACH-08)', () => {
    // The pilot catalog has no tutor role (tutoring agents come with the AI
    // gateway); the check still runs on every role named like one.
    expect(assessorCodesOfTutors(catalog.roles)).toEqual([]);
    const tutor = {
      ...role('student'),
      code: 'ai_tutor',
      permissions: ['assessment.grade.propose'],
    };
    expect(assessorCodesOfTutors([...catalog.roles, tutor])).toEqual([
      'ai_tutor:assessment.grade.propose',
    ]);
  });

  it('keeps every HQ case role apart from every franchise and centre role (OPS-09, CMS-SVC-02)', () => {
    // A report or complaint may concern the franchise's own staff, so the
    // HQ people who read it hold no role inside any franchise.
    const missing = CASE_ROLES.flatMap((hq) =>
      franchiseLevel()
        .filter((entry) => !inConflict(hq, entry.code))
        .map((entry) => `${hq}+${entry.code}`),
    );
    expect(missing).toEqual([]);
  });

  it('never lets a role grant itself or a role it conflicts with (SEC-02)', () => {
    const bad = catalog.roles.flatMap((entry) =>
      entry.grants
        .filter((code) => code === entry.code || inConflict(entry.code, code))
        .map((code) => `${entry.code}->${code}`),
    );
    expect(bad).toEqual([]);
  });

  it('lets franchise and centre roles grant only franchise and centre roles (TEN-01, FMS-09)', () => {
    const levels = new Map(catalog.roles.map((entry) => [entry.code, entry.scopeLevel]));
    const bad = franchiseLevel().flatMap((entry) =>
      entry.grants
        .filter((code) => !['franchise', 'centre'].includes(levels.get(code)!))
        .map((code) => `${entry.code}->${code}`),
    );
    expect(bad).toEqual([]);
  });

  it('lets no role grant an HQ privileged role, except the registrar appointing examiners (DM-5)', () => {
    // The owner approved registrar -> examiner in Milestone 0 (data model
    // 4.5); any other grantor of an HQ privileged role needs a new approval.
    const privileged = new Set(hqPrivileged().map((entry) => entry.code));
    const grants = catalog.roles.flatMap((entry) =>
      entry.grants.filter((code) => privileged.has(code)).map((code) => `${entry.code}->${code}`),
    );
    expect(grants).toEqual(['registrar->examiner']);
  });

  it('lets only the privacy officer decide privacy requests and legal holds (SEC-08)', () => {
    expect(holders('privacy.dsr.manage')).toEqual(['privacy_officer']);
    expect(holders('privacy.legal_hold.manage')).toEqual(['privacy_officer']);
  });

  it('lets only the HQ security auditor read the audit log across tenants (TEN-07, AUD-6)', () => {
    // The affected-tenant query (Milestone 1 task 48) opens for an HQ grant
    // of a role holding audit.event.read: a new holder needs an approval.
    expect(holders('audit.event.read')).toEqual(['security_auditor']);
    expect(role('security_auditor')).toMatchObject({
      scopeLevel: 'hq',
      inheritsDown: true,
      isPrivileged: true,
      requiresMfa: true,
    });
  });

  it('keeps the safeguarding officer a separate HQ role that only handles its cases (OPS-09, REG-04)', () => {
    expect(role('safeguarding_officer')).toMatchObject({
      scopeLevel: 'hq',
      isPrivileged: true,
      requiresMfa: true,
      requiresApproval: true,
      permissions: ['safeguarding.case.handle'],
    });
    expect(holders('safeguarding.case.handle')).toEqual(['safeguarding_officer']);
    expect(conflictsOf('safeguarding_officer')).toEqual(
      [...franchiseLevel().map((entry) => entry.code), 'safeguarding_lead'].sort(),
    );
  });

  it('keeps the safeguarding lead an HQ role that assigns cases but never reads them (OPS-09)', () => {
    expect(role('safeguarding_lead')).toMatchObject({
      scopeLevel: 'hq',
      isPrivileged: true,
      requiresMfa: true,
      permissions: ['safeguarding.case.assign'],
    });
    expect(holders('safeguarding.case.assign')).toEqual(['safeguarding_lead']);
    expect(conflictsOf('safeguarding_lead')).toEqual(
      [...franchiseLevel().map((entry) => entry.code), 'safeguarding_officer'].sort(),
    );
  });

  it('keeps HQ-only codes out of every franchise, centre and self role (task 65 done-when, FMS-09, HEF-04)', () => {
    const hqOnly = [
      'safeguarding.case.handle',
      'safeguarding.case.assign',
      'services.sensitive_case.handle',
      'admissions.equivalence.decide',
      'core.break_glass.review',
      'core.data_export.approve',
      'core.data_export.download',
      'core.tenant.offboard',
      'core.offboarding.review',
      'finance.refund_rules.manage',
      'sis.letter.approve',
      'sis.accommodation.read',
      'franchise.renewal.manage',
      'franchise.exit.approve',
    ];
    const leaks = outsideHq().flatMap((entry) =>
      entry.permissions
        .filter((code) => hqOnly.includes(code))
        .map((code) => `${entry.code}:${code}`),
    );
    expect(leaks).toEqual([]);
  });

  it('gives core.data_export.download to no role: only a time-limited grant tied to one export (TEN-09, task 52)', () => {
    expect(catalog.permissions.map((p) => p.code)).toContain('core.data_export.download');
    expect(holders('core.data_export.download')).toEqual([]);
  });

  it('keeps every new HQ role HQ only, behind MFA and without all-tenant scope', () => {
    for (const code of [
      'hq_finance_officer',
      'hq_finance_approver',
      'safeguarding_officer',
      'safeguarding_lead',
      'hq_support_agent',
      'support_specialist',
      'equivalence_approver',
    ]) {
      expect([code, role(code)]).toEqual([
        code,
        expect.objectContaining({
          scopeLevel: 'hq',
          requiresMfa: true,
          allowsGlobalScope: false,
          objectScopeType: null,
        }),
      ]);
    }
  });
});

describe('role catalog: go-live roles and codes (task 65)', () => {
  it('gives the HQ finance officer the HQ book without any approval code (Q-8, Decisions 33)', () => {
    // Option A (owner decision on PR #62, DM-2): reaches the franchise books
    // below HQ, with finance codes only.
    expect(role('hq_finance_officer')).toMatchObject({
      scopeLevel: 'hq',
      inheritsDown: true,
      isPrivileged: false,
    });
    expect(role('hq_finance_officer').permissions.sort()).toEqual([
      // Milestone 2 task 12: arrears, disputes, payouts, procurement requests,
      // royalty rule drafts and statements; never an approval.
      'finance.arrears.manage',
      // Task 18: fees, awards and invoices of the HQ book.
      'finance.award.request',
      'finance.dispute.manage',
      'finance.fee.manage',
      'finance.fee.read',
      'finance.invoice.issue',
      'finance.invoice.read',
      'finance.ledger.read',
      'finance.procurement.read',
      'finance.procurement.submit',
      // Task 32: imports statements, runs the matching, requests adjustments.
      'finance.reconciliation.manage',
      'finance.refund.request',
      'finance.report.export',
      'finance.report.read',
      'finance.royalty_rule.manage',
      'finance.settlement.read',
      'finance.statement.read',
    ]);
    expect(role('hq_finance_officer').permissions.filter((code) => /approve/.test(code))).toEqual(
      [],
    );
    expect(conflictsOf('hq_finance_officer')).toEqual([
      'finance_approver',
      // Milestone 2 task 12: the officer drafts royalty rules and works
      // disputes and arrears, so never sits on the franchise side, and
      // requests procurement, so never approves it or settlements.
      'finance_officer',
      'franchise_admin',
      'hq_finance_approver',
      'payout_officer',
      'privacy_officer',
      'procurement_approver',
      'security_auditor',
      'settlement_approver',
    ]);
  });

  it('gives the HQ finance approver refunds and refund rules, approved by two people (CMS-FIN-03, REG-06, Decisions 43)', () => {
    // Option A (owner decision on PR #62, DM-2): approves franchise local
    // tuition below HQ.
    expect(role('hq_finance_approver')).toMatchObject({
      scopeLevel: 'hq',
      inheritsDown: true,
      isPrivileged: true,
      requiresApproval: true,
    });
    expect(holders('finance.refund_rules.manage')).toEqual(['hq_finance_approver']);
    expect(holders('finance.refund.approve')).toEqual(['finance_approver', 'hq_finance_approver']);
    expect(conflictsOf('hq_finance_approver')).toEqual([
      // Milestone 2 task 12: it decides franchise statement disputes and
      // approves payout accounts, so never sits on the franchise side.
      'finance_approver',
      'finance_officer',
      'franchise_admin',
      'franchise_director',
      'hq_finance_officer',
      'hq_network_admin',
      'hq_staff_admin',
      // Milestone 2 task 12: it approves payout accounts, so never pays out.
      'payout_officer',
    ]);
  });

  it('lets only HQ finance check teach-out funding evidence (HEF-12, Decisions 37, owner decision 2026-12-23)', () => {
    // Franchise directors submit the evidence; they never check it.
    expect(holders('franchise.funding.check')).toEqual(['hq_finance_approver']);
    expect(role('franchise_director').permissions).not.toContain('franchise.funding.check');
  });

  it('keeps franchise finance reports to the franchise itself (task 66)', () => {
    expect(holders('finance.report.read')).toEqual([
      'finance_approver',
      'finance_officer',
      'hq_finance_approver',
      'hq_finance_officer',
    ]);
    for (const code of ['finance_officer', 'finance_approver']) {
      // A franchise-level role that does not inherit down reads its own
      // tenant only; the report narrows to linked students (task 66).
      expect(role(code)).toMatchObject({ scopeLevel: 'franchise', inheritsDown: false });
    }
  });

  it('lets only the registrar read accommodations and approve letters (CMS-SIS-01, CMS-SIS-06)', () => {
    expect(holders('sis.accommodation.read')).toEqual(['registrar']);
    expect(holders('sis.letter.approve')).toEqual(['registrar']);
    expect(holders('sis.letter.request')).toEqual(['student']);
  });

  it('lets students, applicants and franchise staff report a safeguarding concern (OPS-09, REG-04)', () => {
    // Applicants report too (owner decision 2026-12-24, task 45).
    expect(holders('safeguarding.report.create')).toEqual(
      [...FRANCHISE_STAFF, 'applicant', 'student'].sort(),
    );
  });

  it('lets students, applicants and franchise staff open tickets, and support agents work them (CMS-SVC-02)', () => {
    expect(holders('services.ticket.create')).toEqual(
      [...FRANCHISE_STAFF, 'applicant', 'student'].sort(),
    );
    expect(holders('services.ticket.manage')).toEqual(['hq_support_agent', 'support_agent']);
    expect(role('support_agent')).toMatchObject({ scopeLevel: 'franchise', inheritsDown: false });
    expect(holders('services.sensitive_case.handle')).toEqual(['support_specialist']);
    expect(role('support_specialist')).toMatchObject({ scopeLevel: 'hq', isPrivileged: true });
    expect(role('hq_support_agent')).toMatchObject({
      scopeLevel: 'hq',
      isPrivileged: false,
      requiresApproval: true,
    });
    const franchise = franchiseLevel().map((entry) => entry.code);
    expect(conflictsOf('support_specialist')).toEqual(franchise.sort());
    expect(conflictsOf('hq_support_agent')).toEqual(franchise.sort());
    expect(conflictsOf('support_agent')).toEqual(CASE_ROLES.slice().sort());
  });

  it('lets only the HQ equivalence approver decide equivalence, apart from recruiting (CMS-ADM-06, HEF-02)', () => {
    expect(holders('admissions.equivalence.decide')).toEqual(['equivalence_approver']);
    expect(conflictsOf('equivalence_approver')).toEqual(['counsellor', 'hq_staff_admin']);
  });

  it('lets only the franchise admin publish catalog entries; counsellors draft (task 22, OPS-02, OPS-10)', () => {
    expect(holders('admissions.catalog_entry.publish')).toEqual(['franchise_admin']);
    expect(holders('admissions.lead.manage')).toEqual(['counsellor']);
  });

  it('gives renewal and exit to the franchise director, offboarding to the network admin and its review to the auditor (FMS-10, TEN-09)', () => {
    expect(holders('franchise.renewal.manage')).toEqual(['franchise_director']);
    expect(holders('franchise.exit.approve')).toEqual(['franchise_director']);
    expect(holders('core.tenant.offboard')).toEqual(['hq_network_admin']);
    expect(holders('core.offboarding.review')).toEqual(['security_auditor']);
    expect(holders('core.break_glass.review')).toEqual(['security_auditor']);
    expect(holders('core.data_export.approve')).toEqual(['privacy_officer', 'security_auditor']);
  });

  it('has a grantor and a remover for every new non-privileged role, and none for HQ privileged ones (DM-5)', () => {
    const grantors = (code: string) =>
      catalog.roles.filter((entry) => entry.grants.includes(code)).map((entry) => entry.code);
    const removers = (code: string) =>
      catalog.roles.filter((entry) => entry.removes.includes(code)).map((entry) => entry.code);
    expect(grantors('hq_finance_officer')).toEqual(['hq_staff_admin']);
    expect(grantors('hq_support_agent')).toEqual(['hq_staff_admin']);
    expect(grantors('support_agent').sort()).toEqual(['franchise_admin', 'hq_staff_admin']);
    expect(grantors('equivalence_approver')).toEqual(['registrar']);
    expect(removers('equivalence_approver')).toEqual(['hq_staff_admin']);
    for (const code of [
      'hq_finance_approver',
      'safeguarding_officer',
      'safeguarding_lead',
      'support_specialist',
    ]) {
      expect([code, grantors(code), removers(code)]).toEqual([code, [], []]);
    }
  });
});

/**
 * The later-phase codes of task 64 and the roles that hold them (Decisions
 * 22 and 25; SEC-02 deny by default). A read code opens a page with sample
 * data only; an action code is held by no role until the feature is built.
 * Each is confirmed again in the role-catalog pull request of the milestone
 * that builds its endpoints, which removes it from this list.
 */
// Milestone 2 task 12 confirmed ai.agent.read, ai.agent.approve,
// classroom.discussion.post_own, finance.settlement.read and .approve,
// quality.report.read, people.staff_record.read and finance.procurement.read,
// .submit and .approve (role-catalog-m2.spec.ts holds their holders).
const RESERVED: Readonly<Record<string, readonly string[]>> = {
  'assessment.appeal.decide': [],
  'assessment.appeal.read': ['examiner'],
  'assessment.appeal.submit_own': [],
  'assessment.exam_schedule.manage': [],
  'assessment.exam_schedule.read': ['examiner', 'registrar'],
  'assessment.item_bank.manage': [],
  // Course-scoped examiners only: an HQ-wide reader could see live items of
  // courses they take (security review of task 64; AI-ASSESS-02).
  'assessment.item_bank.read': ['examiner'],
  'compliance.authorization.read': ['franchise_director'],
  'franchise.audit.close': [],
  'franchise.audit.read': ['franchise_admin'],
  'franchise.audit.respond': [],
  'franchise.centre_request.decide': [],
  'franchise.centre_request.read': ['franchise_admin'],
  'franchise.centre_request.submit': [],
  'franchise.network.read': ['franchise_director'],
  'services.ticket.read': ['centre_manager', 'franchise_admin'],
};
const RESERVED_PREFIX = 'Reserved by task 64 (Phase ';
const isReadCode = (code: string): boolean => code.endsWith('.read');

describe('role catalog: later-phase codes (task 64, Decisions 22 and 25)', () => {
  it('marks exactly the task 64 codes as reserved in the catalog', () => {
    const marked = catalog.permissions
      .filter((permission) => permission.description.startsWith(RESERVED_PREFIX))
      .map((permission) => permission.code)
      .sort();
    expect(marked).toEqual(Object.keys(RESERVED).sort());
  });

  it('gives each reserved read code only to the roles that will use its page', () => {
    const actual = Object.fromEntries(Object.keys(RESERVED).map((code) => [code, holders(code)]));
    expect(actual).toEqual(
      Object.fromEntries(
        Object.entries(RESERVED).map(([code, roles]) => [code, [...roles].sort()]),
      ),
    );
  });

  it('gives no role a reserved action code: actions stay locked until built (SEC-02)', () => {
    const held = Object.keys(RESERVED)
      .filter((code) => !isReadCode(code))
      .flatMap((code) => holders(code).map((holder) => `${holder}:${code}`));
    expect(held).toEqual([]);
  });

  it('gives no student or applicant any reserved code', () => {
    const self = catalog.roles.filter((entry) => entry.scopeLevel === 'self');
    const leaks = self.flatMap((entry) =>
      entry.permissions.filter((code) => code in RESERVED).map((code) => `${entry.code}:${code}`),
    );
    expect(leaks).toEqual([]);
  });

  it('binds no endpoint to a reserved code until its milestone confirms it again', () => {
    // A route may declare only a code of the permission registry, and the
    // guard denies any other code, so no endpoint can use a reserved code.
    const bound = Object.keys(PERMISSION_REGISTRY).filter((code) => code in RESERVED);
    expect(bound).toEqual([]);
  });
});

describe('role catalog and the permission registry (task 13, SEC-02)', () => {
  it('declares on routes only codes the catalog file holds', () => {
    const codes = new Set(catalog.permissions.map((permission) => permission.code));
    const declared = Object.entries(PERMISSION_REGISTRY)
      .filter(([, definition]) => !definition.self)
      .map(([code]) => code);
    expect(declared.filter((code) => !codes.has(code))).toEqual([]);
  });
});
