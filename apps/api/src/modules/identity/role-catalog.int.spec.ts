import { LOGIN_ROLES } from '../../platform/index.js';
import { connect } from '../../platform/db/testing/test-database.js';

// The role catalog is control-plane reference data (database design D2 kind
// R, D16, D23; data model 4.5, DM-12; Milestone 0 task 12): every role reads
// it, only app_refdata_sync writes it, and the starter roles are seeded.
// The Milestone 1 roles arrive from apps/api/refdata/role-catalog.json
// through the reference-data sync (task 1), applied after the migrations.

const DB = 'scratch_catalog';
const CATALOG = [
  'core.roles',
  'core.permissions',
  'core.role_permissions',
  'core.role_grantability',
  'core.role_removability',
  'core.role_conflicts',
];

describe('role catalog (D2 kind R, D16)', () => {
  it('holds the starter roles of data model 4.5 and the Milestone 1 roles with their MFA and scope flags', async () => {
    const client = await connect('app_api', DB);
    try {
      const { rows } = await client.query<{ code: string; flags: string }>(
        `SELECT code, concat_ws(' ', scope_level, coalesce(object_scope_type, '-'),
                                CASE WHEN requires_mfa THEN 'mfa' END,
                                CASE WHEN allows_global_scope THEN 'global' END) AS flags
           FROM core.roles ORDER BY code`,
      );
      expect(Object.fromEntries(rows.map((row) => [row.code, row.flags]))).toEqual({
        academic_board: 'hq - mfa',
        academic_reviewer: 'hq - mfa',
        admissions_officer: 'hq - mfa',
        ai_academic_reviewer: 'hq - mfa',
        ai_agent_author: 'hq - mfa',
        ai_governance_lead: 'hq - mfa',
        applicant: 'self -',
        centre_manager: 'centre - mfa',
        cms_editor: 'hq - mfa',
        cms_publisher: 'hq - mfa',
        counsellor: 'franchise - mfa',
        course_author: 'hq - mfa',
        curriculum_reviewer: 'hq - mfa',
        due_diligence_reviewer: 'hq - mfa',
        equivalence_approver: 'hq - mfa',
        examiner: 'hq course_offering mfa',
        finance_approver: 'franchise - mfa',
        finance_officer: 'franchise - mfa',
        financial_aid_officer: 'hq - mfa',
        franchise_admin: 'franchise - mfa',
        franchise_director: 'hq - mfa',
        hq_finance_approver: 'hq - mfa',
        hq_finance_officer: 'hq - mfa',
        hq_network_admin: 'hq - mfa global',
        hq_staff_admin: 'hq - mfa',
        hq_support_agent: 'hq - mfa',
        instructor: 'hq section mfa',
        invigilator: 'centre exam_sitting mfa',
        marker: 'hq section mfa',
        payout_officer: 'hq - mfa',
        platform_admin: 'hq - mfa',
        privacy_officer: 'hq - mfa',
        procurement_approver: 'hq - mfa',
        quality_reviewer: 'hq - mfa',
        registrar: 'hq - mfa global',
        safeguarding_lead: 'hq - mfa',
        safeguarding_officer: 'hq - mfa',
        security_auditor: 'hq - mfa',
        settlement_approver: 'hq - mfa',
        settlement_preparer: 'hq - mfa',
        student: 'self -',
        support_agent: 'franchise - mfa',
        support_specialist: 'hq - mfa',
      });
    } finally {
      await client.end();
    }
  });

  it('never lets platform_admin hold all-tenant scope (D3 rule 3)', async () => {
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      await expect(
        sync.query(
          `UPDATE core.roles SET allows_global_scope = true WHERE code = 'platform_admin'`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await sync.query('ROLLBACK');
      await sync.end();
    }
  });

  it.each(CATALOG)('lets only app_refdata_sync write %s', async (table) => {
    for (const role of LOGIN_ROLES) {
      const client = await connect(role, DB);
      try {
        await client.query('BEGIN');
        const outcome = await client
          .query(`DELETE FROM ${table} WHERE false`)
          .then(() => 'allowed')
          .catch((error: { code?: string }) => error.code);
        await client.query('ROLLBACK');
        const isJunction = !['core.roles', 'core.permissions'].includes(table);
        const expected = role === 'app_refdata_sync' && isJunction ? 'allowed' : '42501';
        expect([role, outcome]).toEqual([role, expected]);

        await client.query('BEGIN');
        const update = await client
          .query(`UPDATE ${table} SET created_at = created_at WHERE false`)
          .then(() => 'allowed')
          .catch((error: { code?: string }) => error.code);
        await client.query('ROLLBACK');
        expect([role, update]).toEqual([role, role === 'app_refdata_sync' ? 'allowed' : '42501']);
      } finally {
        await client.end();
      }
    }
  });

  it('lets app_refdata_sync add a permission as the control plane pushes it', async () => {
    const sync = await connect('app_refdata_sync', DB);
    try {
      await sync.query('BEGIN');
      await sync.query(
        `INSERT INTO core.permissions (code, module, description)
         VALUES ('core.example.read', 'core', 'Example permission')`,
      );
      const { rows } = await sync.query(
        `SELECT 1 FROM core.permissions WHERE code = 'core.example.read'`,
      );
      expect(rows).toHaveLength(1);
    } finally {
      await sync.query('ROLLBACK');
      await sync.end();
    }
  });
});
