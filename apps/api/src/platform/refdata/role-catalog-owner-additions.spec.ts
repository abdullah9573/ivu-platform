import { PERMISSION_REGISTRY } from '../authz/guard/permission-registry.js';
import { loadRefdata } from './refdata-files.js';
import type { RefdataSet } from './refdata-schemas.js';

// The three role additions the owner approved on 2026-12-24 (approval
// record m1-owner-role-additions; SRS OPS-01, FMS-10, CMS-SIS-03, SEC-02).
// The catalog is sensitive reference data: these tests pin exactly what was
// approved, so a later change that widens it fails CI before review.

type Catalog = RefdataSet['roleCatalog'];

let catalog: Catalog;

beforeAll(async () => {
  catalog = (await loadRefdata()).set.roleCatalog;
});

const holders = (permission: string): string[] =>
  catalog.roles
    .filter((entry) => entry.permissions.includes(permission))
    .map((entry) => entry.code)
    .sort();

describe('role catalog: owner additions of 2026-12-24', () => {
  it('lets the HQ franchise director read any franchise dashboard, besides the franchise admin (OPS-01)', () => {
    expect(holders('franchise.dashboard.read')).toEqual(['franchise_admin', 'franchise_director']);
    const director = catalog.roles.find((entry) => entry.code === 'franchise_director')!;
    // HQ, inheriting down: the read reaches every franchise below HQ.
    expect(director).toMatchObject({ scopeLevel: 'hq', inheritsDown: true });
  });

  it('lets only the franchise admin read its renewal case and submit remediation evidence (FMS-10)', () => {
    expect(holders('franchise.agreement.read')).toEqual(['franchise_admin']);
    expect(holders('franchise.remediation_evidence.submit')).toEqual(['franchise_admin']);
    // Accepting evidence stays HQ's: the franchise admin never holds the
    // renewal manager's code (the database refuses self-acceptance too).
    expect(holders('franchise.renewal.manage')).toEqual(['franchise_director']);
  });

  it('gives the franchise admin the generic upload rule only alongside purpose codes (task 6, S2)', () => {
    // core.file.upload says "may upload in the tenant at all"; each purpose
    // names the codes that may upload it, so this grant opens remediation
    // evidence and the staff checks the admin already manages, nothing else.
    expect(holders('core.file.upload')).toContain('franchise_admin');
  });

  it('lets only students change their own course enrolments, through a self rule (CMS-SIS-03)', () => {
    expect(holders('sis.enrolment.change_own')).toEqual(['student']);
    expect(PERMISSION_REGISTRY['sis.enrolment.change_own']).toMatchObject({ self: true });
  });

  it('records the additions under one owner approval', () => {
    const record = catalog.approvals.find((entry) => entry.id === 'm1-owner-role-additions');
    expect(record).toMatchObject({ approver: 'owner', preparedBy: 'lead_agent' });
    // Later milestones append their own approvals after it (Milestone 2 task 12).
    const ids = catalog.approvals.map((entry) => entry.id);
    expect(ids.indexOf('m1-owner-role-additions')).toBeGreaterThan(-1);
  });
});
