import { randomBytes, randomUUID } from 'node:crypto';
import { HQ_TENANT_ID } from '../hq-tenant.js';
import { MIGRATOR_ROLE } from '../roles.js';
import { asOwnerRole } from './identity-fixtures.js';
import { connect, type TestDatabase } from './test-database.js';

// Test-only: a franchise that meets every franchise precondition of the
// lifecycle (Milestone 1 task 21; migration 20261223100400), written as the
// table owner past the guard triggers, as a repair would be, for tests of
// other tasks that move a franchise to `contracted` and `active` through
// the real lifecycle functions: an approved application with its four
// passed due-diligence checks, a current signed agreement (no programs; a
// test that sells adds its own version with signedAgreementFor()), every
// checklist item done, a current passed training check, a verified domain,
// and an approved teach-out plan
// whose funding check is sufficient. Only what is missing is written. The
// actors are made-up ids (loose references), so no real approver is ever a
// preparer (four eyes). FORCE binds the owner too, so the tables are
// unforced for this one transaction only.

const TABLES = [
  'franchise.applications',
  'franchise.due_diligence_checks',
  'franchise.agreements',
  'franchise.agreement_versions',
  'franchise.onboarding_tasks',
  'franchise.tenant_domains',
  'franchise.staff_checks',
  'franchise.teach_out_plans',
  'franchise.teach_out_funding_checks',
] as const;

const TASK_CODES = [
  'authorized_domains',
  'staff_identities',
  'staff_training',
  'payment_configuration',
  'compliance_checklist',
  'refund_rules',
  'complaints_appeals',
  'hef_01_degree_authority',
  'hef_02_academic_credits',
  'hef_03_transnational_publication',
  'hef_04_academic_governance',
  'hef_15_regulatory_reporting',
] as const;

/** Writes what the franchise still lacks for contracting and activation. */
export async function lifecycleReadyFor(database: TestDatabase, tenantId: string): Promise<void> {
  // A current staff member (a made-up person), when the franchise has none:
  // activation needs every current staff member trained, and at least one.
  const staff = await asOwnerRole(database, 'fn_core_memberships', async (memberships) => {
    const found = await memberships.query<{ id: string }>(
      `SELECT m.id::text FROM core.memberships m
        WHERE m.tenant_id = $1 AND m.status = 'active' AND m.valid_from <= now()
          AND (m.valid_to IS NULL OR m.valid_to > now())`,
      [tenantId],
    );
    return found.rows.map((row) => row.id);
  });
  if (staff.length === 0) {
    const personId = randomUUID();
    const owner = await connect(MIGRATOR_ROLE, database);
    try {
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE core.persons NO FORCE ROW LEVEL SECURITY');
      await owner.query('INSERT INTO core.persons (id) VALUES ($1)', [personId]);
      await owner.query('ALTER TABLE core.persons FORCE ROW LEVEL SECURITY');
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    } finally {
      await owner.end();
    }
    const membershipId = randomUUID();
    await asOwnerRole(database, 'fn_core_memberships', (memberships) =>
      memberships.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 minute')`,
        [tenantId, membershipId, personId],
      ),
    );
    staff.push(membershipId);
  }
  const client = await connect(MIGRATOR_ROLE, database);
  try {
    await client.query('BEGIN');
    for (const table of TABLES) {
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    let applicationId = (
      await client.query<{ id: string }>(
        `SELECT a.id::text FROM franchise.applications a
          WHERE a.tenant_id = $1 AND a.created_tenant_id = $2 AND a.status = 'approved'`,
        [HQ_TENANT_ID, tenantId],
      )
    ).rows[0]?.id;
    if (applicationId === undefined) {
      applicationId = randomUUID();
      await client.query(
        `INSERT INTO franchise.applications (tenant_id, id, applicant_person_id,
           proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
           registration_number, country_code, city, dek_id, status, submitted_at, decided_by,
           decided_at, decision_reason_code, created_tenant_id)
         VALUES ($1, $2, $3, $1, 'franchise', 'hybrid', 'Example Learning Partners Ltd', 'EX-1',
                 'XA', 'Example City', $4, 'approved', now(), $5, now(), 'example_approval', $6)`,
        [HQ_TENANT_ID, applicationId, randomUUID(), randomUUID(), randomUUID(), tenantId],
      );
    }
    for (const checkType of ['risk', 'finance', 'legal', 'academic']) {
      await client.query(
        `INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type, status,
           opened_by, reviewer_person_id, outcome_reason_code, decided_at)
         VALUES ($1, $2, $3, 'passed', $4, $5, 'example_passed', now())
         ON CONFLICT (tenant_id, application_id, check_type) DO NOTHING`,
        [HQ_TENANT_ID, applicationId, checkType, randomUUID(), randomUUID()],
      );
    }
    const agreement = await client.query(
      `SELECT 1 FROM franchise.agreements a WHERE a.tenant_id = $1`,
      [tenantId],
    );
    if (agreement.rowCount === 0) {
      const agreementId = randomUUID();
      await client.query(
        `INSERT INTO franchise.agreements (tenant_id, id, application_id, status, created_by)
         VALUES ($1, $2, $3, 'signed', $4)`,
        [tenantId, agreementId, applicationId, randomUUID()],
      );
      await client.query(
        `INSERT INTO franchise.agreement_versions (tenant_id, agreement_id, version_no,
           franchise_type, effective_from, expires_on, renewal_notice_days, status, prepared_by,
           signed_file_id, signature_provider, signature_reference, evidence_recorded_by,
           evidence_recorded_at, signed_at)
         VALUES ($1, $2, 1, 'hybrid', '2020-01-01', '2099-12-31', 30, 'signed', $3, $4,
                 'local-fake', 'fixture', $3, now(), now())`,
        [tenantId, agreementId, randomUUID(), randomUUID()],
      );
    }
    for (const code of TASK_CODES) {
      await client.query(
        `INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, evidence_file_id,
           recorded_by)
         SELECT $1, $2, 'done', $3, $4
          WHERE NOT EXISTS (SELECT 1 FROM franchise.onboarding_tasks t
                             WHERE t.tenant_id = $1 AND t.code = $2)`,
        [tenantId, code, randomUUID(), randomUUID()],
      );
    }
    await client.query(
      `INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, status,
         added_by, verified_by, verified_at)
       SELECT $1, $2, $3, 'verified', $4, $5, now()
        WHERE NOT EXISTS (SELECT 1 FROM franchise.tenant_domains d
                           WHERE d.tenant_id = $1 AND d.status = 'verified')`,
      [
        tenantId,
        `f${randomBytes(6).toString('hex')}.example.com`,
        randomBytes(32).toString('base64url'),
        randomUUID(),
        randomUUID(),
      ],
    );
    for (const membershipId of staff) {
      await client.query(
        `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome, checked_on,
           evidence_file_id, recorded_by)
         SELECT $1, $2, 'training', 'passed', '2026-01-01', $3, $4
          WHERE NOT EXISTS (SELECT 1 FROM franchise.current_staff_checks($1) s
                             WHERE s.membership_id = $2 AND s.kind = 'training'
                               AND s.outcome = 'passed')`,
        [tenantId, membershipId, randomUUID(), randomUUID()],
      );
    }
    let planId = (
      await client.query<{ id: string }>(
        `SELECT p.id::text FROM franchise.teach_out_plans p
          WHERE p.tenant_id = $1 AND p.status IN ('approved', 'active')`,
        [tenantId],
      )
    ).rows[0]?.id;
    if (planId === undefined) {
      planId = randomUUID();
      await client.query(
        `INSERT INTO franchise.teach_out_plans (tenant_id, id, version_no, successor_tenant_id,
           plan_file_id, status, prepared_by, approved_by, approved_at)
         SELECT $1, $2, COALESCE(max(p.version_no), 0) + 1, $3, $4, 'approved', $5, $6, now()
           FROM franchise.teach_out_plans p WHERE p.tenant_id = $1`,
        [tenantId, planId, HQ_TENANT_ID, randomUUID(), randomUUID(), randomUUID()],
      );
    }
    await client.query(
      `INSERT INTO franchise.teach_out_funding_checks (tenant_id, plan_id, reason, instrument,
         currency, amount_minor, term_cost_minor, delivery_cost_6m_minor, evidence_file_id,
         enrolled_count, submitted_by, status, checked_by, checked_at, check_reason_code)
       SELECT $1, $2, 'activation', 'deposit', 'XTS', 100000, 50000, 60000, $3, 0, $4,
              'sufficient', $5, now(), 'example_checked'
        WHERE NOT franchise.teach_out_funded($1)`,
      [tenantId, planId, randomUUID(), randomUUID(), randomUUID()],
    );
    for (const table of TABLES) {
      await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
