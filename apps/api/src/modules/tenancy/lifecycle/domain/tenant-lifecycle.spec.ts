import {
  TENANT_STATUSES,
  TENANT_STATUS_TRANSITIONS,
  lifecycleRefusal,
  pendingLifecycleAction,
  transitionRule,
} from './tenant-lifecycle.js';

// The FMS-08 transition table and the student-protection read rule
// (Milestone 1 task 15; Decisions 9 and 12). The database holds the same
// table; tenant-lifecycle.int.spec.ts compares them.

describe('franchise lifecycle transitions (FMS-08)', () => {
  it('allows exactly the FMS-08 path and nothing else', () => {
    const allowed = TENANT_STATUSES.flatMap((from) =>
      TENANT_STATUSES.filter((to) => transitionRule(from, to) !== undefined).map(
        (to) => `${from}>${to}`,
      ),
    ).sort();

    expect(allowed).toEqual(
      [
        'prospect>applicant',
        'applicant>due_diligence',
        'due_diligence>approved',
        'approved>contracted',
        'contracted>onboarding',
        'onboarding>active',
        'active>suspended',
        'suspended>active',
        'active>expired',
        'suspended>expired',
        'active>terminated',
        'suspended>terminated',
        'contracted>terminated',
        'onboarding>terminated',
        'expired>exited',
        'terminated>exited',
      ].sort(),
    );
  });

  it('refuses a transition to the same status, backwards, or out of an end state', () => {
    for (const status of TENANT_STATUSES) expect(transitionRule(status, status)).toBeUndefined();
    expect(transitionRule('active', 'onboarding')).toBeUndefined();
    expect(transitionRule('terminated', 'active')).toBeUndefined();
    expect(transitionRule('exited', 'active')).toBeUndefined();
    expect(transitionRule('expired', 'terminated')).toBeUndefined();
  });

  it('needs two people to activate, reinstate or end a franchise (Decision 9)', () => {
    for (const [from, to] of [
      ['onboarding', 'active'],
      ['suspended', 'active'],
      ['active', 'expired'],
      ['suspended', 'expired'],
      ['active', 'terminated'],
      ['suspended', 'terminated'],
      ['contracted', 'terminated'],
      ['onboarding', 'terminated'],
      ['expired', 'exited'],
      ['terminated', 'exited'],
    ] as const) {
      expect(transitionRule(from, to)?.approval).toBe('two_person');
    }
  });

  it('lets one person suspend, with a review afterwards (Decision 12)', () => {
    expect(transitionRule('active', 'suspended')).toEqual({
      from: 'active',
      to: 'suspended',
      approval: 'single_reviewed',
      permission: 'franchise.lifecycle.suspend',
    });
  });

  it('names a franchise_director permission for every transition', () => {
    const director = new Set([
      'franchise.application.decide',
      'franchise.agreement.approve',
      'franchise.lifecycle.activate',
      'franchise.lifecycle.suspend',
      'franchise.lifecycle.reinstate',
      'franchise.lifecycle.terminate',
    ]);
    for (const entry of TENANT_STATUS_TRANSITIONS)
      expect(director.has(entry.permission)).toBe(true);
  });
});

describe('who may recruit and enrol (FMS-07, FMS-08, REG-06)', () => {
  it('lets only an active tenant recruit or enrol', () => {
    for (const status of TENANT_STATUSES) {
      for (const activity of ['recruit', 'enrol'] as const) {
        expect(lifecycleRefusal(status, activity) === null).toBe(status === 'active');
      }
    }
  });

  it('names why: suspended, ended, or not live yet', () => {
    expect(lifecycleRefusal('suspended', 'recruit')).toBe('core.tenant_suspended');
    expect(lifecycleRefusal('expired', 'enrol')).toBe('core.tenant_ended');
    expect(lifecycleRefusal('terminated', 'enrol')).toBe('core.tenant_ended');
    expect(lifecycleRefusal('exited', 'recruit')).toBe('core.tenant_ended');
    expect(lifecycleRefusal('onboarding', 'enrol')).toBe('core.tenant_not_live');
  });
});

describe('the action a pending change waits for (task 15b)', () => {
  it('names one action for every change that waits for a second HQ person, and none for others', () => {
    const waiting = TENANT_STATUS_TRANSITIONS.filter((entry) => entry.approval !== 'single').map(
      (entry) => `${entry.from}>${entry.to}:${pendingLifecycleAction(entry.from, entry.to)}`,
    );
    expect(waiting.sort()).toEqual(
      [
        'onboarding>active:activate',
        'active>suspended:suspension_review',
        'suspended>active:reinstate',
        'active>expired:expire',
        'suspended>expired:expire',
        'active>terminated:terminate',
        'suspended>terminated:terminate',
        'contracted>terminated:terminate',
        'onboarding>terminated:terminate',
        'expired>exited:exit',
        'terminated>exited:exit',
      ].sort(),
    );
    // Each action's permission is one approve route's code.
    for (const entry of TENANT_STATUS_TRANSITIONS.filter((rule) => rule.approval !== 'single')) {
      expect(entry.permission).toMatch(
        /^franchise\.lifecycle\.(activate|suspend|reinstate|terminate)$/,
      );
    }
  });
});
