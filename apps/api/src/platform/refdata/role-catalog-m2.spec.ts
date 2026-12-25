import { loadRefdata } from './refdata-files.js';
import type { RefdataSet } from './refdata-schemas.js';

// The Milestone 2 role catalog (task 12; sensitive reference data, merged
// only after the owner approves on the pull request). Done when: the
// catalog test passes; each new conflict is tested; no franchise role holds
// a curriculum, agent-approval, settlement-approval or kill-switch code
// (HEF-04, OPS-07, SEC-02).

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
const inConflict = (a: string, b: string): boolean =>
  catalog.conflicts.some((conflict) => conflict.roles.includes(a) && conflict.roles.includes(b));
const grantors = (code: string): string[] =>
  catalog.roles.filter((entry) => entry.grants.includes(code)).map((entry) => entry.code);
const removers = (code: string): string[] =>
  catalog.roles.filter((entry) => entry.removes.includes(code)).map((entry) => entry.code);

/** The HQ roles task 12 adds. */
const NEW_ROLES = [
  'course_author',
  'curriculum_reviewer',
  'ai_agent_author',
  'ai_governance_lead',
  'settlement_preparer',
  'settlement_approver',
  'financial_aid_officer',
  'procurement_approver',
  'quality_reviewer',
  'instructor',
  'ai_academic_reviewer',
  'payout_officer',
];

/** Its two privileged roles: their holders come from the bootstrap runbook (DM-5). */
const PRIVILEGED_NEW_ROLES = ['ai_governance_lead', 'settlement_approver', 'payout_officer'];

describe('Milestone 2 role catalog (task 12)', () => {
  it('keeps every new role HQ only, behind MFA, without all-tenant scope; the instructor on one section', () => {
    for (const code of NEW_ROLES) {
      const sectionRole = code === 'instructor';
      expect([code, role(code)]).toEqual([
        code,
        expect.objectContaining({
          scopeLevel: 'hq',
          requiresMfa: true,
          allowsGlobalScope: false,
          // Like marker: granted on one section, never tenant-wide (data model 4.4).
          objectScopeType: sectionRole ? 'section' : null,
          inheritsDown: !sectionRole,
        }),
      ]);
    }
    expect(NEW_ROLES.filter((code) => role(code).isPrivileged)).toEqual(PRIVILEGED_NEW_ROLES);
  });

  it('gives no franchise or centre role a curriculum, agent-approval, settlement-approval or kill-switch code (HEF-04, OPS-07, SEC-02)', () => {
    const forbidden = (code: string) =>
      code.startsWith('curriculum.') ||
      code === 'ai.agent.approve' ||
      code === 'ai.agent.manage' ||
      code === 'ai.kill_switch.manage' ||
      code === 'finance.settlement.approve' ||
      code === 'finance.settlement.prepare';
    const leaks = catalog.roles
      .filter((entry) => entry.scopeLevel === 'franchise' || entry.scopeLevel === 'centre')
      .flatMap((entry) =>
        entry.permissions.filter(forbidden).map((code) => `${entry.code}:${code}`),
      );
    expect(leaks).toEqual([]);
  });

  it.each([
    ['settlement_preparer', 'settlement_approver'],
    ['settlement_approver', 'hq_finance_officer'],
    ['course_author', 'curriculum_reviewer'],
    ['course_author', 'academic_reviewer'],
    ['ai_agent_author', 'ai_academic_reviewer'],
    ['course_author', 'ai_academic_reviewer'],
    ['ai_agent_author', 'ai_governance_lead'],
    ['procurement_approver', 'hq_finance_officer'],
  ])('keeps %s and %s apart (a preparer never approves; an author never reviews)', (a, b) => {
    expect(inConflict(a, b)).toBe(true);
  });

  it('never gives one role both the preparing and the approving code of a step', () => {
    const pairs = [
      ['finance.settlement.prepare', 'finance.settlement.approve'],
      ['finance.royalty_rule.manage', 'finance.royalty_rule.approve'],
      ['curriculum.draft.manage', 'curriculum.version.review'],
      ['ai.agent.manage', 'ai.agent.approve'],
      ['ai.lesson.request', 'ai.lesson.review'],
      ['finance.procurement.submit', 'finance.procurement.approve'],
      ['finance.payout_account.request', 'finance.payout_account.approve'],
      ['finance.statement_dispute.submit', 'finance.statement_dispute.decide'],
    ];
    const both = pairs.flatMap(([prepare, approve]) =>
      catalog.roles
        .filter(
          (entry) => entry.permissions.includes(prepare!) && entry.permissions.includes(approve!),
        )
        .map((entry) => `${entry.code}:${prepare}+${approve}`),
    );
    expect(both).toEqual([]);
  });

  it('lets the two Q-14 approvers approve agent versions, and only HQ AI governance stop them', () => {
    expect(holders('ai.agent.approve')).toEqual(['ai_academic_reviewer', 'ai_governance_lead']);
    expect(holders('ai.lesson.review')).toEqual(['ai_academic_reviewer']);
    expect(holders('ai.agent.manage')).toEqual(['ai_agent_author']);
    expect(holders('ai.kill_switch.manage')).toEqual(['ai_governance_lead']);
  });

  it('gives settlement approval only to the settlement approver, preparation only to the preparer', () => {
    expect(holders('finance.settlement.approve')).toEqual(['settlement_approver']);
    expect(holders('finance.settlement.prepare')).toEqual(['settlement_preparer']);
  });

  it('gives royalty rules their own codes, prepared by HQ finance and approved by the HQ approver (task 20)', () => {
    expect(holders('finance.royalty_rule.manage')).toEqual(['hq_finance_officer']);
    expect(holders('finance.royalty_rule.approve')).toEqual(['hq_finance_approver']);
  });

  it('gives students their own classroom, tutor, adviser, library, aid and survey codes only', () => {
    expect(role('student').permissions.sort()).toEqual(
      [
        'ai.adviser.use_own',
        'ai.tutor.use_own',
        'assessment.attempt.submit',
        'classroom.content.read_own',
        'classroom.discussion.post_own',
        'classroom.session.join',
        'finance.aid.apply_own',
        'library.resource.read',
        'quality.survey.respond_own',
        'safeguarding.report.create',
        'services.ticket.create',
        'sis.enrolment.change_own',
        'sis.letter.request',
        'sis.record.read_own',
      ].sort(),
    );
  });

  it('lets the registrar appoint academic staff and the staff admin remove them; no grantor for the privileged roles (DM-5)', () => {
    // Owner decision 2026-12-20: appointing academic staff stays with the registrar.
    const academic = ['course_author', 'curriculum_reviewer', 'instructor', 'ai_academic_reviewer'];
    for (const code of NEW_ROLES) {
      const expectedGrantors = PRIVILEGED_NEW_ROLES.includes(code)
        ? []
        : academic.includes(code)
          ? ['registrar']
          : ['hq_staff_admin'];
      const expectedRemovers = PRIVILEGED_NEW_ROLES.includes(code) ? [] : ['hq_staff_admin'];
      expect([code, grantors(code), removers(code)]).toEqual([
        code,
        expectedGrantors,
        expectedRemovers,
      ]);
    }
  });

  it('keeps academic appointees apart from the staff admin, as the academic reviewer is', () => {
    expect(inConflict('hq_staff_admin', 'curriculum_reviewer')).toBe(true);
    expect(inConflict('hq_staff_admin', 'instructor')).toBe(true);
    expect(inConflict('hq_staff_admin', 'ai_academic_reviewer')).toBe(true);
  });

  it('keeps agent approval on a new role that needs an approval to grant, not on the existing academic reviewer (Q-14)', () => {
    expect(role('ai_academic_reviewer').requiresApproval).toBe(true);
    expect(role('academic_reviewer').permissions).not.toContain('ai.agent.approve');
    // It still reviews curriculum versions, so its grant needs an approval too.
    expect(role('academic_reviewer').requiresApproval).toBe(true);
  });

  it('puts payouts on a privileged role whose grant needs a second person (FINF-05)', () => {
    expect(holders('finance.payout.manage')).toEqual(['payout_officer']);
    for (const code of holders('finance.payout.manage')) {
      expect([code, role(code).requiresApproval, role(code).isPrivileged]).toEqual([
        code,
        true,
        true,
      ]);
    }
  });

  it('keeps every HQ role that writes settlement, payout, royalty, dispute or arrears data apart from every franchise money role', () => {
    const writeCodes = [
      'finance.settlement.prepare',
      'finance.settlement.approve',
      'finance.payout.manage',
      'finance.payout_account.approve',
      'finance.royalty_rule.manage',
      'finance.royalty_rule.approve',
      'finance.dispute.manage',
      'finance.statement_dispute.decide',
      'finance.arrears.manage',
    ];
    const franchiseMoney = ['franchise_admin', 'finance_officer', 'finance_approver'];
    const writers = catalog.roles
      .filter((entry) => entry.scopeLevel === 'hq')
      .filter((entry) => entry.permissions.some((code) => writeCodes.includes(code)))
      .map((entry) => entry.code);
    expect(writers.length).toBeGreaterThan(0);
    const open = writers.flatMap((hq) =>
      franchiseMoney
        .filter((franchise) => !inConflict(hq, franchise))
        .map((franchise) => `${hq}/${franchise}`),
    );
    expect(open).toEqual([]);
  });

  it.each([
    ['franchise_admin', 'hq_finance_approver'],
    ['finance_approver', 'hq_finance_approver'],
    ['course_author', 'academic_board'],
    ['settlement_approver', 'franchise_admin'],
    ['settlement_approver', 'finance_officer'],
    ['settlement_approver', 'finance_approver'],
    ['settlement_approver', 'hq_staff_admin'],
    ['settlement_approver', 'hq_network_admin'],
    ['settlement_approver', 'franchise_director'],
  ])('keeps the requesting side %s and the deciding side %s apart across roles', (a, b) => {
    expect(inConflict(a, b)).toBe(true);
  });

  it('pairs every holder of a starting code with every holder of its deciding code', () => {
    const pairs = [
      ['finance.statement_dispute.submit', 'finance.statement_dispute.decide'],
      ['finance.payout_account.request', 'finance.payout_account.approve'],
      ['finance.settlement.prepare', 'finance.settlement.approve'],
      ['finance.procurement.submit', 'finance.procurement.approve'],
      ['curriculum.draft.manage', 'curriculum.version.approve'],
      ['curriculum.draft.manage', 'curriculum.version.review'],
      ['ai.agent.manage', 'ai.agent.approve'],
      ['ai.lesson.request', 'ai.lesson.review'],
      // Payouts (task 48): who pays out never approves what is paid, nor
      // reconciles it.
      ['finance.settlement.approve', 'finance.payout.manage'],
      ['finance.settlement.prepare', 'finance.payout.manage'],
      ['finance.payout_account.approve', 'finance.payout.manage'],
      ['finance.payout.manage', 'finance.reconciliation.manage'],
    ];
    const open = pairs.flatMap(([start, decide]) =>
      holders(start!).flatMap((a) =>
        holders(decide!)
          .filter((b) => a !== b && !inConflict(a, b))
          .map((b) => `${a}(${start}) / ${b}(${decide})`),
      ),
    );
    expect(open).toEqual([]);
  });

  it('gives every holder of the same review, approve or decide code the same grant-approval requirement', () => {
    const decidingCodes = [
      ...new Set(
        catalog.roles.flatMap((entry) =>
          entry.permissions.filter((code) => /\.(review|approve|decide)$/.test(code)),
        ),
      ),
    ];
    const mixed = decidingCodes.filter(
      (code) =>
        new Set(
          catalog.roles
            .filter((entry) => entry.permissions.includes(code))
            .map((entry) => entry.requiresApproval),
        ).size > 1,
    );
    expect(mixed).toEqual([]);
  });

  it('records the approval against this pull request, not a placeholder', () => {
    expect(catalog.approvals.at(-1)?.pullRequest).toBeGreaterThan(140);
  });

  it('marks the new personal-data and stop codes sensitive', () => {
    const sensitive = new Set(
      catalog.permissions.filter((entry) => entry.isSensitive).map((entry) => entry.code),
    );
    for (const code of [
      'ai.kill_switch.manage',
      'ai.monitoring.read',
      'classroom.recording.manage',
      'finance.aid.review',
      'finance.aid.decide',
      'finance.payout_account.request',
      'finance.payout_account.approve',
      'people.staff_record.manage',
    ]) {
      expect([code, sensitive.has(code)]).toEqual([code, true]);
    }
  });

  it('confirms the task 64 codes this milestone builds: no reserved prefix left on them', () => {
    for (const code of [
      'ai.agent.read',
      'ai.agent.approve',
      'classroom.discussion.post_own',
      'finance.settlement.read',
      'finance.settlement.approve',
      'quality.report.read',
      'people.staff_record.read',
      'finance.procurement.read',
      'finance.procurement.submit',
      'finance.procurement.approve',
    ]) {
      const entry = catalog.permissions.find((permission) => permission.code === code);
      expect([code, entry?.description.startsWith('Reserved by task 64')]).toEqual([code, false]);
    }
  });

  it('records the catalog under its own approval, pending the owner', () => {
    expect(catalog.approvals.at(-1)).toMatchObject({
      id: 'm2-12-milestone-2-catalog',
      approver: 'owner',
      preparedBy: 'lead_agent',
    });
  });
});
