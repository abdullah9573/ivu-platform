import type { CallerAccess } from '../../../../platform/index.js';
import {
  INCIDENT_QUERY_PERMISSION,
  IncidentQueryError,
  MAX_INCIDENT_WINDOW_DAYS,
  checkIncidentWindow,
  incidentAuditScope,
} from './incident-query.js';

// Who may run the affected-tenant query, and over what window (Milestone 1
// task 48; TEN-07, TEN-05, SEC-12; threat model AUD-6). Only a current,
// standard HQ grant of a role that holds audit.event.read and inherits down
// (security_auditor) opens the query; everything else fails closed.

const HQ = '019b2a00-0000-7000-8000-000000000001';
const FRANCHISE = '019b2a00-0000-7000-8000-0000000000f1';
const NOW = new Date('2026-12-22T12:00:00Z');

type Grant = CallerAccess['grants'][number];

function grant(overrides: Partial<Grant> = {}, role: Partial<Grant['role']> = {}): Grant {
  return {
    id: '019b2a00-0000-7000-8000-0000000000a1',
    tenantId: HQ,
    scopeObjectId: null,
    kind: 'standard',
    status: 'approved',
    revokedAt: null,
    validFrom: new Date('2026-12-01T00:00:00Z'),
    validTo: null,
    ...overrides,
    role: {
      code: 'security_auditor',
      inheritsDown: true,
      allowsGlobalScope: false,
      permissions: [INCIDENT_QUERY_PERMISSION, 'core.access_review.read'],
      ...role,
    },
  };
}

function access(grants: readonly Grant[], tenantIds = [HQ, FRANCHISE]): CallerAccess {
  return {
    personId: '019b2a00-0000-7000-8000-0000000000b1',
    memberships: [],
    grants,
    tenantIds,
    validUntil: null,
  };
}

function refusal(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof IncidentQueryError) return error.code;
    throw error;
  }
  return undefined;
}

describe('affected-tenant query scope (TEN-07, AUD-6)', () => {
  it('gives a security auditor on HQ the whole loaded subtree', () => {
    expect(incidentAuditScope(access([grant()]), HQ, NOW)).toEqual({
      tenantIds: [HQ, FRANCHISE],
      grantId: '019b2a00-0000-7000-8000-0000000000a1',
    });
  });

  it('refuses a caller without audit.event.read, even with an HQ role that inherits down', () => {
    const registrar = grant({}, { code: 'registrar', permissions: ['sis.record.read'] });
    expect(refusal(() => incidentAuditScope(access([registrar]), HQ, NOW))).toBe(
      'security.not_incident_auditor',
    );
  });

  it('refuses audit.event.read held below HQ (a franchise-level grant)', () => {
    expect(
      refusal(() => incidentAuditScope(access([grant({ tenantId: FRANCHISE })]), HQ, NOW)),
    ).toBe('security.not_incident_auditor');
  });

  it('refuses a break-glass, object-scoped, non-inheriting, revoked or ended grant', () => {
    for (const bad of [
      grant({ kind: 'break_glass' }),
      grant({ scopeObjectId: '019b2a00-0000-7000-8000-0000000000c1' }),
      grant({}, { inheritsDown: false }),
      grant({ status: 'revoked' }),
      grant({ revokedAt: new Date('2026-12-20T00:00:00Z') }),
      grant({ validTo: new Date('2026-12-22T11:59:59Z') }),
      grant({ validFrom: new Date('2026-12-22T12:00:01Z') }),
    ]) {
      expect(refusal(() => incidentAuditScope(access([bad]), HQ, NOW))).toBe(
        'security.not_incident_auditor',
      );
    }
  });

  it('refuses a caller with no grants and an empty scope', () => {
    expect(refusal(() => incidentAuditScope(access([], []), HQ, NOW))).toBe(
      'security.not_incident_auditor',
    );
    expect(refusal(() => incidentAuditScope(access([grant()], []), HQ, NOW))).toBe(
      'security.not_incident_auditor',
    );
  });
});

describe('affected-tenant query window', () => {
  const day = 24 * 60 * 60 * 1000;

  it('accepts a window that starts before it ends, in the past, at most the limit long', () => {
    const to = new Date(NOW.getTime() - day);
    const from = new Date(to.getTime() - MAX_INCIDENT_WINDOW_DAYS * day);
    expect(refusal(() => checkIncidentWindow(from, to, NOW))).toBeUndefined();
  });

  it('refuses an empty or reversed window', () => {
    expect(refusal(() => checkIncidentWindow(NOW, NOW, NOW))).toBe('security.window_invalid');
    expect(refusal(() => checkIncidentWindow(NOW, new Date(NOW.getTime() - 1), NOW))).toBe(
      'security.window_invalid',
    );
  });

  it('refuses a window that starts in the future', () => {
    const from = new Date(NOW.getTime() + 1);
    expect(refusal(() => checkIncidentWindow(from, new Date(from.getTime() + day), NOW))).toBe(
      'security.window_invalid',
    );
  });

  it('refuses a window longer than the limit (purpose-bound, TEN-05)', () => {
    const to = NOW;
    const from = new Date(to.getTime() - MAX_INCIDENT_WINDOW_DAYS * day - 1);
    expect(refusal(() => checkIncidentWindow(from, to, NOW))).toBe('security.window_too_long');
  });
});
