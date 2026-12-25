// Phase 2a of the demo seed: what has no API route, written the way the CMS
// pilot journey test writes it (apps/api/src/testing/cms-pilot/pilot-world.ts):
//
// - the fake demo country XD, its approved launch policy and the fixture
//   program's authorization, as the reference-data sync role writes them
//   (no real country is approved: XD is an ISO user-assigned code, Q-14);
// - two franchise tenants and a centre (tenant birth needs a franchise
//   application or a centre request, D13), as the tenancy owner role.
//
// Every row has a fixed id, so a second run finds it and writes nothing.
import { actAs, inTransaction } from './db.js';

/** The fake demo country (ISO 3166-1 user-assigned code). */
export const DEMO_COUNTRY = 'XD';
/** The fixture program EX-CERT v2 (apps/api/refdata/fixtures/curriculum.json). */
export const PROGRAM_VERSION = '019b2a01-0000-7000-8000-000000000412';
/** The fixture course EX101 v1, which has no requisites. */
export const COURSE_VERSION = '019b2a01-0000-7000-8000-000000000302';

/** Fixed ids of the demo rows (prefix 019b2a0d: local demo). */
export const DEMO_IDS = {
  policy: '019b2a0d-0000-7000-8000-000000000201',
  authorization: '019b2a0d-0000-7000-8000-000000000202',
  territory: '019b2a0d-0000-7000-8000-000000000301',
  north: '019b2a0d-0000-7000-8000-000000000101',
  south: '019b2a0d-0000-7000-8000-000000000102',
  centre: '019b2a0d-0000-7000-8000-000000000103',
};

const LEGAL_AREAS = [
  'franchise_disclosure',
  'registration',
  'education_licensing',
  'consumer_protection',
  'tax',
  'privacy',
  'employment',
  'ai_delivery',
];
const SIGNATORIES = [
  'academic_board',
  'registrar',
  'legal_counsel',
  'security_officer',
  'franchise_director',
];

const signoffs = JSON.stringify(
  SIGNATORIES.map((role, index) => ({
    role,
    signatory: `demo_signatory_${index}`,
    signed_on: '2026-12-01',
  })),
);

/**
 * The demo country, its approved policy and the program authorization.
 * @param {Record<string, string>} env The local settings.
 * @returns {Promise<void>}
 */
export async function demoCountry(env) {
  await inTransaction(env, 'app_refdata_sync', async (client) => {
    await client.query(
      `INSERT INTO ref.countries (code, name, default_currency, default_timezone)
       VALUES ($1, 'Example Demo Land (fake demo country)', 'XTS', 'UTC') ON CONFLICT DO NOTHING`,
      [DEMO_COUNTRY],
    );
    const review = JSON.stringify(
      LEGAL_AREAS.map((area) => ({
        area,
        outcome: 'cleared',
        evidence_ref: `demo/evidence/${area}`,
        reviewed_on: '2026-12-01',
      })),
    );
    await client.query(
      `INSERT INTO compliance.country_policies (id, country_code, version_no, launch_status,
         residency_rule, effective_from, approved_by, approval_ref, legal_review, signoffs)
       VALUES ($1, $2, 1, 'approved', 'none', '2020-01-01', 'local_demo', 'local-demo',
               $3::jsonb, $4::jsonb)
       ON CONFLICT DO NOTHING`,
      [DEMO_IDS.policy, DEMO_COUNTRY, review, signoffs],
    );
    const exists = await client.query(
      'SELECT 1 FROM compliance.program_authorizations WHERE id = $1',
      [DEMO_IDS.authorization],
    );
    if (exists.rowCount > 0) return;
    await client.query(
      `INSERT INTO compliance.program_authorizations (id, program_version_id, country_code,
         delivery_mode, awarding_body, qualification_level, accreditation_scope, recognition_notes,
         valid_from, approved_by, approval_ref, signoffs)
       VALUES ($1, $2, $3, 'online', 'Imperial Virtual University', 'ce',
               'Fake local demo authorization; not a legal approval.',
               'Local demo data only.', '2020-01-01T00:00:00Z', 'local_demo', 'local-demo', $4::jsonb)`,
      [DEMO_IDS.authorization, PROGRAM_VERSION, DEMO_COUNTRY, signoffs],
    );
    await client.query(
      `INSERT INTO compliance.program_authorization_locations
         (program_authorization_id, location_type, location_ref) VALUES ($1, 'online', '*')`,
      [DEMO_IDS.authorization],
    );
  });
}

/**
 * One network tenant under its parent, with its closure rows, as
 * fn_core_tenancy (the fixture createNetworkTenant), unless it exists.
 * @param {import('pg').Client} client As app_migrator, in the transaction.
 * @param {{ id: string, type: 'franchise' | 'centre', name: string, parentId: string }} tenant The tenant.
 * @returns {Promise<void>}
 */
async function networkTenant(client, tenant) {
  const found = await client.query('SELECT 1 FROM core.tenants WHERE id = $1', [tenant.id]);
  if (found.rowCount > 0) return;
  const status = tenant.type === 'centre' ? 'active' : 'approved';
  const source = tenant.type === 'centre' ? 'centre_request' : 'franchise_application';
  await client.query(
    `INSERT INTO core.tenants (id, type, name, country_code, home_cell, timezone, status,
                               source_type, source_id)
     VALUES ($1, $2, $3, $4, 'cell-1', 'UTC', $5, $6, app.uuidv7())`,
    [tenant.id, tenant.type, tenant.name, DEMO_COUNTRY, status, source],
  );
  await client.query(
    'INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id) VALUES ($1, now(), $2)',
    [tenant.id, tenant.parentId],
  );
  await client.query(
    `INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
     SELECT $1::uuid, $1::uuid, 0
     UNION ALL
     SELECT c.ancestor_id, $1::uuid, c.depth + 1 FROM core.tenant_closure c
      WHERE c.descendant_id = $2::uuid`,
    [tenant.id, tenant.parentId],
  );
}

/**
 * The demo tenants: franchises North and South under HQ, a centre under North.
 * @param {Record<string, string>} env The local settings.
 * @param {string} hqTenantId HQ's tenant id.
 * @param {string} actorId The operator recorded on audit events.
 * @returns {Promise<void>}
 */
export async function demoTenants(env, hqTenantId, actorId) {
  await inTransaction(env, 'app_migrator', async (client) => {
    await client.query('SET ROLE fn_core_tenancy');
    await actAs(client, actorId);
    await networkTenant(client, {
      id: DEMO_IDS.north,
      type: 'franchise',
      name: 'Example North Learning Partners',
      parentId: hqTenantId,
    });
    await networkTenant(client, {
      id: DEMO_IDS.south,
      type: 'franchise',
      name: 'Example South Learning Partners',
      parentId: hqTenantId,
    });
    await networkTenant(client, {
      id: DEMO_IDS.centre,
      type: 'centre',
      name: 'Example North City Centre',
      parentId: DEMO_IDS.north,
    });
    await client.query('RESET ROLE');
  });
}
