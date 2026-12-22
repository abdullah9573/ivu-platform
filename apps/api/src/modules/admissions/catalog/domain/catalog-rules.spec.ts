import {
  catalogErrorOf,
  catalogGateRequest,
  catalogVisibility,
  gateLocationFor,
  marketCountryAllowed,
  mayPublish,
} from './catalog-rules.js';

// The catalog's rules without a database (Milestone 1 task 22; CMS-ADM-01,
// HEF-03, REG-01, REG-02, Decisions 16).

const NOW = new Date('2027-03-01T12:00:00Z');
const LATER = new Date('2027-06-01T00:00:00Z');
const EARLIER = new Date('2027-02-01T00:00:00Z');
const AUTHORIZATION = '019b2a02-0000-7000-8000-000000000201';

describe('public catalog visibility (task 22, REG-02, Decisions 16)', () => {
  it('shows an allowed entry open, with the authorization whose recognition text it shows', () => {
    expect(
      catalogVisibility(
        { allowed: true, programAuthorizationId: AUTHORIZATION },
        AUTHORIZATION,
        LATER,
        NOW,
      ),
    ).toEqual({
      shown: true,
      open: true,
      closedReason: null,
      programAuthorizationId: AUTHORIZATION,
    });
  });

  it('shows an allowed entry past its deadline as closed', () => {
    expect(
      catalogVisibility(
        { allowed: true, programAuthorizationId: AUTHORIZATION },
        AUTHORIZATION,
        EARLIER,
        NOW,
      ),
    ).toMatchObject({ shown: true, open: false, closedReason: 'deadline_passed' });
  });

  it('marks a program without a current approved authorization not open, with no recognition text', () => {
    for (const reasonCode of [
      'compliance.authorization_expired',
      'compliance.authorization_not_yet_valid',
      'compliance.authorization_signoffs_incomplete',
    ] as const) {
      expect(catalogVisibility({ allowed: false, reasonCode }, AUTHORIZATION, LATER, NOW)).toEqual({
        shown: true,
        open: false,
        closedReason: 'authorization_not_current',
        programAuthorizationId: null,
      });
    }
    expect(
      catalogVisibility(
        { allowed: false, reasonCode: 'compliance.program_version_retired' },
        AUTHORIZATION,
        LATER,
        NOW,
      ),
    ).toMatchObject({ shown: true, open: false, closedReason: 'program_version_retired' });
  });

  it('shows recognition text only under the authorization the entry was published with (HEF-03)', () => {
    expect(
      catalogVisibility(
        { allowed: true, programAuthorizationId: '019b2a02-0000-7000-8000-000000000299' },
        AUTHORIZATION,
        LATER,
        NOW,
      ),
    ).toEqual({
      shown: true,
      open: false,
      closedReason: 'authorization_not_current',
      programAuthorizationId: null,
    });
  });

  it('hides a program not authorized for the country, an unapproved country and a franchise that may not recruit', () => {
    for (const reasonCode of [
      'compliance.program_not_authorized',
      'compliance.country_not_approved',
      'compliance.country_review_incomplete',
      'compliance.country_signoffs_incomplete',
      'compliance.location_not_authorized',
      'compliance.authorization_awarding_body_mismatch',
      'compliance.authorization_level_mismatch',
      'core.tenant_suspended',
      'core.tenant_ended',
      'core.tenant_not_live',
      'compliance.request_invalid',
    ] as const) {
      expect(catalogVisibility({ allowed: false, reasonCode }, AUTHORIZATION, LATER, NOW)).toEqual({
        shown: false,
      });
    }
  });
});

describe('catalog markets (task 22, REG-01)', () => {
  it('locates online delivery online and other modes country-wide', () => {
    expect(gateLocationFor('online')).toEqual({ type: 'online', ref: '*' });
    expect(gateLocationFor('hybrid')).toEqual({ type: 'country', ref: '*' });
    expect(gateLocationFor('support_centre')).toEqual({ type: 'country', ref: '*' });
  });

  it('asks the gate about recruitment for the entry market', () => {
    expect(
      catalogGateRequest({
        tenantId: '019b2a02-0000-7000-8000-0000000000aa',
        programVersionId: '019b2a01-0000-7000-8000-000000000402',
        countryCode: 'XA',
        deliveryMode: 'online',
      }),
    ).toMatchObject({ activity: 'recruit', deliveryCountryCode: 'XA', deliveryMode: 'online' });
  });

  it('never lets the drafter of an entry publish it (maker-checker, OPS-10)', () => {
    const drafter = '019b2a03-0000-7000-8000-0000000000d1';
    expect(mayPublish(drafter, drafter)).toBe(false);
    expect(mayPublish(drafter, '019b2a03-0000-7000-8000-0000000000d2')).toBe(true);
  });

  it('lets a franchise market only in its own country', () => {
    expect(marketCountryAllowed('XA', 'XA')).toBe(true);
    expect(marketCountryAllowed('XA', 'XB')).toBe(false);
    // HQ and regions have no country and draft no entries in the pilot.
    expect(marketCountryAllowed(null, 'XB')).toBe(false);
  });

  it('maps an admissions trigger message to its fixed code only', () => {
    const database = new Error('admissions.catalog_entry_not_editable: only a draft changes');
    expect(catalogErrorOf(new Error('Failed query', { cause: database }))?.code).toBe(
      'admissions.catalog_entry_not_editable',
    );
    expect(catalogErrorOf(new Error('admissions.unknown: x'))).toBeUndefined();
  });
});
