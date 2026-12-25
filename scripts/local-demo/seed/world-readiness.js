// Phase 2b of the demo seed: the franchise preconditions of contracting and
// activation, ported from the test fixtures lifecycleReadyFor() and
// signedAgreementFor() (apps/api/src/platform/db/testing/), which the CMS
// pilot journey test uses too. Several of them have routes, but those need
// real DNS (domain verification), an e-signature evidence file and a dozen
// evidence uploads; locally they are written as the table owner, with the
// tables unforced for this one transaction only, as the fixtures do. The
// lifecycle steps themselves then run through the API (lifecycle.js).
// Only what is missing is written. Fake values only.
import { randomBytes } from 'node:crypto';
import { inTransaction } from './db.js';
import { DEMO_COUNTRY, DEMO_IDS, PROGRAM_VERSION } from './world-reference.js';

const TABLES = [
  'franchise.applications',
  'franchise.due_diligence_checks',
  'franchise.agreements',
  'franchise.agreement_versions',
  'franchise.agreement_programs',
  'franchise.agreement_services',
  'franchise.territory_rights',
  'franchise.onboarding_tasks',
  'franchise.tenant_domains',
  'franchise.staff_checks',
  'franchise.teach_out_plans',
  'franchise.teach_out_funding_checks',
];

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
];

/**
 * Runs `work` as app_migrator with the franchise tables unforced.
 * @param {Record<string, string>} env The local settings.
 * @param {(client: import('pg').Client) => Promise<void>} work The writes.
 * @returns {Promise<void>}
 */
function asTableOwner(env, work) {
  return inTransaction(env, 'app_migrator', async (client) => {
    for (const table of TABLES)
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    await work(client);
    for (const table of TABLES) await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
  });
}

/**
 * The demo country's root territory (kind R reference data), when missing.
 * @param {import('pg').Client} client The owner connection.
 * @returns {Promise<void>}
 */
async function countryTerritory(client) {
  const found = await client.query('SELECT 1 FROM franchise.territories WHERE id = $1', [
    DEMO_IDS.territory,
  ]);
  if (found.rowCount > 0) return;
  await client.query(
    `INSERT INTO franchise.territories (id, country_code, area_code, level, name)
     VALUES ($1, $2, $2, 'country', 'Example Demo Land')`,
    [DEMO_IDS.territory, DEMO_COUNTRY],
  );
  await client.query(
    'INSERT INTO franchise.territory_closure (ancestor_id, descendant_id, depth) VALUES ($1, $1, 0)',
    [DEMO_IDS.territory],
  );
}

/**
 * The approved franchise application behind the tenant, with its four passed checks.
 * @param {import('pg').Client} client The owner connection.
 * @param {string} hqTenantId HQ.
 * @param {string} tenantId The franchise.
 * @returns {Promise<string>} The application id.
 */
async function approvedApplication(client, hqTenantId, tenantId) {
  const found = await client.query(
    `SELECT a.id::text FROM franchise.applications a
      WHERE a.tenant_id = $1 AND a.created_tenant_id = $2 AND a.status = 'approved'`,
    [hqTenantId, tenantId],
  );
  if (found.rows[0]) return found.rows[0].id;
  const { rows } = await client.query(
    `INSERT INTO franchise.applications (tenant_id, id, applicant_person_id,
       proposed_parent_tenant_id, proposed_type, franchise_model, legal_entity_name,
       registration_number, country_code, city, dek_id, status, submitted_at, decided_by,
       decided_at, decision_reason_code, created_tenant_id)
     VALUES ($1, app.uuidv7(), app.uuidv7(), $1, 'franchise', 'hybrid',
             'Example Demo Partners Ltd', 'EX-DEMO', $3, 'Example City', app.uuidv7(), 'approved',
             now(), app.uuidv7(), now(), 'example_approval', $2)
     RETURNING id::text`,
    [hqTenantId, tenantId, DEMO_COUNTRY],
  );
  for (const checkType of ['risk', 'finance', 'legal', 'academic']) {
    await client.query(
      `INSERT INTO franchise.due_diligence_checks (tenant_id, application_id, check_type, status,
         opened_by, reviewer_person_id, outcome_reason_code, decided_at)
       VALUES ($1, $2, $3, 'passed', app.uuidv7(), app.uuidv7(), 'example_passed', now())`,
      [hqTenantId, rows[0].id, checkType],
    );
  }
  return rows[0].id;
}

/**
 * A signed agreement listing the program, a recruitment service and a
 * non-exclusive right on the demo country, when the franchise has none.
 * @param {import('pg').Client} client The owner connection.
 * @param {string} tenantId The franchise.
 * @param {string} applicationId Its application.
 * @param {string} expiresOn The end of the term.
 * @returns {Promise<void>}
 */
async function signedAgreement(client, tenantId, applicationId, expiresOn) {
  const found = await client.query('SELECT 1 FROM franchise.agreements WHERE tenant_id = $1', [
    tenantId,
  ]);
  if (found.rowCount > 0) return;
  const agreement = await client.query(
    `INSERT INTO franchise.agreements (tenant_id, id, application_id, status, created_by)
     VALUES ($1, app.uuidv7(), $2, 'signed', app.uuidv7()) RETURNING id::text`,
    [tenantId, applicationId],
  );
  const version = await client.query(
    `INSERT INTO franchise.agreement_versions (tenant_id, id, agreement_id, version_no,
       franchise_type, effective_from, expires_on, renewal_notice_days, status, prepared_by,
       signed_file_id, signature_provider, signature_reference, evidence_recorded_by,
       evidence_recorded_at, signed_at)
     VALUES ($1, app.uuidv7(), $2, 1, 'hybrid', '2020-01-01', $3, 120, 'signed', app.uuidv7(),
             app.uuidv7(), 'local-fake', 'local-demo', app.uuidv7(), now(), now())
     RETURNING id::text`,
    [tenantId, agreement.rows[0].id, expiresOn],
  );
  const versionId = version.rows[0].id;
  await client.query(
    `INSERT INTO franchise.agreement_programs (tenant_id, agreement_version_id, program_id)
     SELECT $1::uuid, $2::uuid, v.program_id FROM curriculum.program_versions v WHERE v.id = $3`,
    [tenantId, versionId, PROGRAM_VERSION],
  );
  await client.query(
    `INSERT INTO franchise.agreement_services (tenant_id, agreement_version_id, service_code)
     VALUES ($1, $2, 'recruitment')`,
    [tenantId, versionId],
  );
  await client.query(
    `INSERT INTO franchise.territory_rights (tenant_id, agreement_version_id, territory_id,
       exclusivity, online_recruitment_rule, valid_from, valid_to, created_by)
     VALUES ($1, $2, $3, 'non_exclusive', 'allowed', '2020-01-01', $4::date + 1, app.uuidv7())`,
    [tenantId, versionId, DEMO_IDS.territory, expiresOn],
  );
}

/**
 * The checklist, a verified domain and a funded, approved teach-out plan.
 * @param {import('pg').Client} client The owner connection.
 * @param {string} hqTenantId HQ (the successor of the teach-out plan).
 * @param {string} tenantId The franchise.
 * @returns {Promise<void>}
 */
async function onboardingDone(client, hqTenantId, tenantId) {
  for (const code of TASK_CODES) {
    await client.query(
      `INSERT INTO franchise.onboarding_tasks (tenant_id, code, status, evidence_file_id, recorded_by)
       SELECT $1, $2, 'done', app.uuidv7(), app.uuidv7()
        WHERE NOT EXISTS (SELECT 1 FROM franchise.onboarding_tasks t WHERE t.tenant_id = $1 AND t.code = $2)`,
      [tenantId, code],
    );
  }
  await client.query(
    `INSERT INTO franchise.tenant_domains (tenant_id, domain, verification_token, status, added_by,
       verified_by, verified_at)
     SELECT $1, $2, $3, 'verified', app.uuidv7(), app.uuidv7(), now()
      WHERE NOT EXISTS (SELECT 1 FROM franchise.tenant_domains d WHERE d.tenant_id = $1 AND d.status = 'verified')`,
    [tenantId, `demo-${tenantId.slice(-4)}.example.com`, randomBytes(32).toString('base64url')],
  );
  await client.query(
    `INSERT INTO franchise.teach_out_plans (tenant_id, id, version_no, successor_tenant_id,
       plan_file_id, status, prepared_by, approved_by, approved_at)
     SELECT $1, app.uuidv7(), 1, $2, app.uuidv7(), 'approved', app.uuidv7(), app.uuidv7(), now()
      WHERE NOT EXISTS (SELECT 1 FROM franchise.teach_out_plans p WHERE p.tenant_id = $1)`,
    [tenantId, hqTenantId],
  );
  await client.query(
    `INSERT INTO franchise.teach_out_funding_checks (tenant_id, plan_id, reason, instrument,
       currency, amount_minor, term_cost_minor, delivery_cost_6m_minor, evidence_file_id,
       enrolled_count, submitted_by, status, checked_by, checked_at, check_reason_code)
     SELECT $1, p.id, 'activation', 'deposit', 'XTS', 100000, 50000, 60000, app.uuidv7(), 0,
            app.uuidv7(), 'sufficient', app.uuidv7(), now(), 'example_checked'
       FROM franchise.teach_out_plans p
      WHERE p.tenant_id = $1 AND NOT franchise.teach_out_funded($1)`,
    [tenantId],
  );
}

/**
 * Everything the two franchises need before contracting and activation,
 * except the staff training checks (trainingChecks, once staff exist).
 * @param {Record<string, string>} env The local settings.
 * @param {string} hqTenantId HQ.
 * @returns {Promise<void>}
 */
export async function franchiseReadiness(env, hqTenantId) {
  await asTableOwner(env, async (client) => {
    await countryTerritory(client);
    const terms = [
      [DEMO_IDS.north, '2099-12-31'],
      // South's term ends soon, so its renewal case is due (FMS-07).
      [DEMO_IDS.south, '2027-03-31'],
    ];
    for (const [tenantId, expiresOn] of terms) {
      const applicationId = await approvedApplication(client, hqTenantId, tenantId);
      await signedAgreement(client, tenantId, applicationId, expiresOn);
      await onboardingDone(client, hqTenantId, tenantId);
    }
  });
}

/**
 * A current passed training check for every current staff member of the
 * franchise (activation needs every one trained).
 * @param {Record<string, string>} env The local settings.
 * @param {string} tenantId The franchise.
 * @returns {Promise<void>}
 */
export async function trainingChecks(env, tenantId) {
  await asTableOwner(env, async (client) => {
    // The memberships are read as their owner role, as the fixture does.
    await client.query('SET ROLE fn_core_memberships');
    const { rows } = await client.query(
      `SELECT m.id::text FROM core.memberships m
        WHERE m.tenant_id = $1 AND m.status = 'active' AND m.valid_from <= now()
          AND (m.valid_to IS NULL OR m.valid_to > now())`,
      [tenantId],
    );
    await client.query('RESET ROLE');
    for (const { id } of rows) {
      await client.query(
        `INSERT INTO franchise.staff_checks (tenant_id, membership_id, kind, outcome, checked_on,
           evidence_file_id, recorded_by)
         SELECT $1, $2, 'training', 'passed', current_date, app.uuidv7(), app.uuidv7()
          WHERE NOT EXISTS (SELECT 1 FROM franchise.current_staff_checks($1) s
                             WHERE s.membership_id = $2 AND s.kind = 'training' AND s.outcome = 'passed')`,
        [tenantId, id],
      );
    }
  });
}
