import type { OperationalAlert } from '../../../../platform/index.js';
import {
  DAILY_CHECK_WARNING,
  alertAfterCheck,
  alertCheckRefused,
  forgetCheckAlerts,
  type CheckFacts,
} from './check-alerts.js';

// The shared alerts of the manual and the automatic duplicate check
// (Milestone 1 task 23; threat model PG-12; security review of PR #75).

const TENANT = '019b2a00-0000-7000-8000-0000000000a1';
const LEAD = '019b2a00-0000-7000-8000-0000000000b1';
const NOW = new Date('2026-12-22T10:00:00Z');

function facts(change: Partial<CheckFacts> = {}): CheckFacts {
  return {
    result: 'none',
    checksToday: 1,
    disputesCapped: false,
    createdAt: new Date('2026-12-20T10:00:00Z'),
    contactRecordedAt: new Date('2026-12-21T10:00:00Z'),
    ...change,
  };
}

function run(change: Partial<CheckFacts>, actor: 'counsellor' | 'automatic' = 'counsellor') {
  const alerts: OperationalAlert[] = [];
  alertAfterCheck((alert) => alerts.push(alert), {
    tenantId: TENANT,
    leadId: LEAD,
    actor,
    facts: facts(change),
    now: NOW,
  });
  return alerts;
}

describe('duplicate-check alerts (PG-12)', () => {
  beforeEach(() => forgetCheckAlerts());

  it('alerts on a check soon after the lead was created for both actors, naming the actor', () => {
    const recent = { createdAt: new Date(NOW.getTime() - 60_000) };
    expect(run(recent, 'automatic')).toEqual([
      expect.objectContaining({
        code: 'lead-create-then-check',
        message: expect.stringContaining('(automatic)') as unknown,
      }),
    ]);
    expect(run(recent, 'counsellor').map((alert) => alert.code)).toEqual([
      'lead-create-then-check',
    ]);
  });

  it('alerts on a manual check soon after the server recorded the contact', () => {
    const recent = { contactRecordedAt: new Date(NOW.getTime() - 60_000) };
    expect(run(recent, 'counsellor').map((alert) => alert.code)).toEqual([
      'lead-create-then-check',
    ]);
    // The automatic check always runs at the contacted step: no signal there.
    expect(run(recent, 'automatic')).toEqual([]);
  });

  it('raises the daily warning at or past the threshold, once per tenant per day', () => {
    expect(run({ checksToday: DAILY_CHECK_WARNING - 1 })).toEqual([]);
    expect(run({ checksToday: DAILY_CHECK_WARNING + 3 }).map((alert) => alert.code)).toEqual([
      'lead-duplicate-checks-high',
    ]);
    expect(run({ checksToday: DAILY_CHECK_WARNING + 4 })).toEqual([]);
  });

  it('alerts once per burst when a cap queues a dispute, with IDs only', () => {
    const first = run({ disputesCapped: true });
    expect(first.map((alert) => alert.code)).toEqual(['lead-disputes-capped']);
    expect(run({ disputesCapped: true })).toEqual([]);
  });

  it('alerts once per burst of refused checks per reason', () => {
    const alerts: OperationalAlert[] = [];
    const refuse = (reasonCode: string) =>
      alertCheckRefused((alert) => alerts.push(alert), {
        tenantId: TENANT,
        leadId: LEAD,
        actor: 'automatic',
        reasonCode,
        now: NOW,
      });
    refuse('duplicate_check_rate_limited');
    refuse('duplicate_check_rate_limited');
    refuse('duplicate_check_daily_cap');
    expect(alerts.map((alert) => alert.message)).toEqual([
      expect.stringContaining('duplicate_check_rate_limited') as unknown,
      expect.stringContaining('duplicate_check_daily_cap') as unknown,
    ]);
  });
});
