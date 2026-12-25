import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  APPLY_PERMISSION,
  CATALOG_CODES,
  FRANCHISE_LEVEL_CODES,
  HQ_OPERATIONS,
  isKnownPermission,
  PENDING_CODES,
  PERMISSIONS,
} from './permissions';
import { PORTALS, needsOf } from './portals';

// The backend role catalog is reference data, not code: reading the file in a test is not an import
// of apps/api (CONTRIBUTING.md section 4). It keeps this list and the catalog in step (task 37).
const CATALOG = path.resolve(import.meta.dirname, '../../../../api/refdata/role-catalog.json');
const SRC = path.resolve(import.meta.dirname, '../..');

interface Catalog {
  permissions: { code: string }[];
  roles: { code: string; scopeLevel: string; permissions: string[] }[];
}
const catalog = JSON.parse(readFileSync(CATALOG, 'utf8')) as Catalog;
const catalogCodes = new Set(catalog.permissions.map((p) => p.code));

/** Every non-test source file of the web app. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('permission codes and the role catalog (task 37, Decisions 17 and 22)', () => {
  it('mirrors the catalog exactly', () => {
    expect([...CATALOG_CODES].sort()).toEqual([...catalogCodes].sort());
  });

  it('knows which catalog codes franchise and centre roles hold', () => {
    const franchiseLevel = new Set(
      catalog.roles
        .filter((r) => r.scopeLevel === 'franchise' || r.scopeLevel === 'centre')
        .flatMap((r) => r.permissions),
    );
    expect([...FRANCHISE_LEVEL_CODES.catalog].sort()).toEqual([...franchiseLevel].sort());
    for (const code of FRANCHISE_LEVEL_CODES.pending) expect(code in PENDING_CODES).toBe(true);
  });

  it('keeps every pending code out of the catalog, so its approval moves it here', () => {
    for (const code of Object.keys(PENDING_CODES)) {
      expect(catalogCodes.has(code), `${code} is in the catalog now: move it`).toBe(false);
    }
  });

  it('names the task that must add each pending code', () => {
    // The backend task whose endpoints a headquarters operations screen calls (task 43: tasks 18,
    // 22 and 32). Task 64 settled every code the web app proposed, so none waits for it.
    for (const task of Object.values(PENDING_CODES)) expect(task).toMatch(/^M1-(18|22|32)$/);
  });

  it('opens each later-phase page by its read code and keeps its action code with no role (task 64, Decisions 22)', () => {
    const holders = (code: string) =>
      catalog.roles.filter((r) => r.permissions.includes(code)).map((r) => r.code);
    const rules = Object.values(PORTALS).flatMap((p) => [...p.nav, ...(p.pages ?? [])]);
    // [page, read code, action code, the roles that may hold the action]
    const pages: [string, string, string, string[]][] = [
      ['/staff/appeals', 'assessment.appeal.read', 'assessment.appeal.decide', []],
      ['/franchise/quality', 'franchise.audit.read', 'franchise.audit.respond', []],
      // Milestone 2 task 12 gives settlement approval to the HQ settlement approver.
      [
        '/hq/settlements',
        'finance.settlement.read',
        'finance.settlement.approve',
        ['settlement_approver'],
      ],
      ['/hq/quality', 'quality.report.read', 'franchise.audit.close', []],
    ];
    for (const [href, read, action, actionHolders] of pages) {
      const rule = rules.find((r) => r.href === href);
      expect(rule && needsOf(rule), href).toEqual([read, action]);
      expect(holders(read).length, `${read} has a holder`).toBeGreaterThan(0);
      expect(holders(action), `${action} is held only by its roles`).toEqual(actionHolders);
    }
  });

  it('checks only codes that exist in the catalog or wait for their backend task', () => {
    const used = new Set<string>([
      APPLY_PERMISSION,
      ...HQ_OPERATIONS,
      ...Object.values(PERMISSIONS).flat(),
    ]);
    for (const portal of Object.values(PORTALS)) {
      for (const entry of [...portal.nav, ...(portal.pages ?? [])])
        for (const code of needsOf(entry)) used.add(code);
    }
    // Every `needs: '<code>'` in screens and in the mock server, which stands in for the API.
    for (const file of sources(SRC)) {
      for (const match of readFileSync(file, 'utf8').matchAll(/needs:\s*'([a-z0-9_.]+)'/g)) {
        used.add(match[1] ?? '');
      }
    }
    const unknown = [...used].filter((code) => !isKnownPermission(code));
    expect(unknown).toEqual([]);
  });

  it('denies by default: an unknown code is not a known permission', () => {
    expect(isKnownPermission('sis.record.read_own')).toBe(true);
    expect(isKnownPermission('made.up.code')).toBe(false);
    expect(isKnownPermission('')).toBe(false);
  });

  it('gives each pilot role at least one menu it can open', () => {
    const menuCodes = new Set<string>([
      APPLY_PERMISSION,
      ...Object.values(PORTALS).flatMap((p) => p.nav.flatMap(needsOf)),
    ]);
    expect(menuCodes.has('core.membership.manage')).toBe(true);
    const withoutScreens = new Set([
      // Roles whose screens come with later tasks: grading, curriculum, credentials, privacy,
      // audit, the CMS (its own admin), the platform and the HQ network screens of tasks 42 and 43.
      'invigilator',
      'academic_reviewer',
      'marker',
      'academic_board',
      'privacy_officer',
      'security_auditor',
      'platform_admin',
      'hq_network_admin',
      'due_diligence_reviewer',
      'cms_editor',
      'cms_publisher',
      // Franchise finance screens (refunds, ledger) come with tasks 18 and 63; the HQ finance
      // officer opens the headquarters Finance screens of task 43.
      'finance_approver',
      // Go-live roles of task 65 whose screens come with tasks 45 (safeguarding cases), 55
      // (sensitive support cases) and 56 (credential equivalence decisions).
      'safeguarding_officer',
      'safeguarding_lead',
      'support_specialist',
      'equivalence_approver',
      // Milestone 2 roles (task 12), whose screens come with the Milestone 2 frontend tasks 74 to 78.
      'course_author',
      'curriculum_reviewer',
      'ai_agent_author',
      'ai_governance_lead',
      'settlement_preparer',
      'financial_aid_officer',
      'procurement_approver',
      'quality_reviewer',
      'instructor',
      'ai_academic_reviewer',
      'payout_officer',
    ]);
    for (const role of catalog.roles) {
      if (withoutScreens.has(role.code)) continue;
      expect(
        role.permissions.some((code) => menuCodes.has(code)),
        `${role.code} opens no menu`,
      ).toBe(true);
    }
  });
});
