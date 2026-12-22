import { randomUUID } from 'node:crypto';
import { MIGRATOR_ROLE } from '../roles.js';
import { connect, type TestDatabase } from './test-database.js';

// Test-only: a signed franchise agreement (Milestone 1 task 20), written as
// the table owner past the guard triggers, as a repair would be, for tests
// of other tasks whose franchises sell through the enrollment gate (task 16
// with the agreement step of task 20) and need a current agreement listing
// their programs. FORCE binds the owner too, so the agreement tables are
// unforced for this one transaction only. The overlap trigger still runs.
// Actors and the signed file are made-up ids (loose references).

const AGREEMENT_TABLES = [
  'franchise.agreements',
  'franchise.agreement_versions',
  'franchise.agreement_programs',
  'franchise.agreement_services',
  'franchise.territory_rights',
] as const;

/** What the signed agreement allows. */
export interface SignedAgreementFixture {
  /** Program versions whose programs the agreement lists. */
  readonly programVersionIds: readonly string[];
  readonly franchiseType?: 'online' | 'support_centre' | 'hybrid';
  readonly services?: readonly string[];
  /** Territory rights, exclusive unless said otherwise, for the whole term. */
  readonly territoryIds?: readonly string[];
  /**
   * Countries the franchise holds a right on (the country's root area,
   * created when missing): the gate requires a current right in the
   * delivery country (FMS-03).
   */
  readonly countries?: readonly string[];
  readonly exclusivity?: 'exclusive' | 'non_exclusive';
  /** The online recruitment rule of every right; `allowed` unless said otherwise. */
  readonly onlineRecruitmentRule?: 'allowed' | 'not_allowed';
  /** The term; defaults to 2020-01-01 to 2099-12-31. */
  readonly effectiveFrom?: string;
  readonly expiresOn?: string;
}

/** Writes a signed agreement for `tenantId` and returns the version id. */
export async function signedAgreementFor(
  database: TestDatabase,
  tenantId: string,
  fixture: SignedAgreementFixture,
): Promise<string> {
  const client = await connect(MIGRATOR_ROLE, database);
  const agreementId = randomUUID();
  const versionId = randomUUID();
  const effectiveFrom = fixture.effectiveFrom ?? '2020-01-01';
  const expiresOn = fixture.expiresOn ?? '2099-12-31';
  try {
    await client.query('BEGIN');
    for (const table of AGREEMENT_TABLES) {
      await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    // One agreement per franchise: a franchise made ready for the lifecycle
    // (lifecycleReadyFor(), task 21) already has one; this version then
    // replaces its version as the current one (the highest number).
    const existing = await client.query<{ id: string; next_no: number }>(
      `SELECT a.id::text,
              (SELECT COALESCE(max(v.version_no), 0) + 1 FROM franchise.agreement_versions v
                WHERE v.tenant_id = a.tenant_id AND v.agreement_id = a.id)::int AS next_no
         FROM franchise.agreements a WHERE a.tenant_id = $1`,
      [tenantId],
    );
    const current = existing.rows[0];
    if (current === undefined) {
      await client.query(
        `INSERT INTO franchise.agreements (tenant_id, id, application_id, status, created_by)
         VALUES ($1, $2, $3, 'signed', $4)`,
        [tenantId, agreementId, randomUUID(), randomUUID()],
      );
    }
    await client.query(
      `INSERT INTO franchise.agreement_versions (tenant_id, id, agreement_id, version_no,
         franchise_type, effective_from, expires_on, renewal_notice_days, status, prepared_by,
         signed_file_id, signature_provider, signature_reference, evidence_recorded_by,
         evidence_recorded_at, signed_at)
       VALUES ($1, $2, $3, $9, $4, $5, $6, 30, 'signed', $7, $8, 'local-fake', 'fixture', $7,
               now(), now())`,
      [
        tenantId,
        versionId,
        current?.id ?? agreementId,
        fixture.franchiseType ?? 'hybrid',
        effectiveFrom,
        expiresOn,
        randomUUID(),
        randomUUID(),
        current?.next_no ?? 1,
      ],
    );
    await client.query(
      `INSERT INTO franchise.agreement_programs (tenant_id, agreement_version_id, program_id)
       SELECT DISTINCT $1::uuid, $2::uuid, v.program_id FROM curriculum.program_versions v
        WHERE v.id = ANY ($3::uuid[])`,
      [tenantId, versionId, fixture.programVersionIds],
    );
    for (const service of fixture.services ?? ['recruitment']) {
      await client.query(
        `INSERT INTO franchise.agreement_services (tenant_id, agreement_version_id, service_code)
         VALUES ($1, $2, $3)`,
        [tenantId, versionId, service],
      );
    }
    const territoryIds = [...(fixture.territoryIds ?? [])];
    for (const country of fixture.countries ?? []) {
      const found = await client.query<{ id: string }>(
        `SELECT t.id::text FROM franchise.territories t
          WHERE t.country_code = $1 AND t.level = 'country'`,
        [country],
      );
      let rootId = found.rows[0]?.id;
      if (rootId === undefined) {
        rootId = randomUUID();
        await client.query(
          `INSERT INTO franchise.territories (id, country_code, area_code, level, name)
           VALUES ($1, $2, $2, 'country', $3)`,
          [rootId, country, `Example Land ${country}`],
        );
        await client.query(
          `INSERT INTO franchise.territory_closure (ancestor_id, descendant_id, depth)
           VALUES ($1, $1, 0)`,
          [rootId],
        );
      }
      territoryIds.push(rootId);
    }
    for (const territoryId of territoryIds) {
      await client.query(
        `INSERT INTO franchise.territory_rights (tenant_id, agreement_version_id, territory_id,
           exclusivity, online_recruitment_rule, valid_from, valid_to, created_by)
         VALUES ($1, $2, $3, $4, $8, $5::date, $6::date + 1, $7)`,
        [
          tenantId,
          versionId,
          territoryId,
          fixture.exclusivity ?? 'exclusive',
          effectiveFrom,
          expiresOn,
          randomUUID(),
          fixture.onlineRecruitmentRule ?? 'allowed',
        ],
      );
    }
    for (const table of AGREEMENT_TABLES) {
      await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
    await client.query('COMMIT');
    return versionId;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Test-only: a territory and its closure rows (kind R reference data),
 * written as the table owner in one transaction, as the reference-data sync
 * would (a child closure row only with its new parent). Returns the id.
 */
export async function territoryFixture(
  database: TestDatabase,
  input: {
    readonly countryCode: string;
    readonly areaCode: string;
    readonly level: 'country' | 'region' | 'district' | 'city';
    readonly parentId?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const client = await connect(MIGRATOR_ROLE, database);
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO franchise.territories (id, country_code, parent_id, area_code, level, name)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        input.countryCode,
        input.parentId ?? null,
        input.areaCode,
        input.level,
        `Example ${input.areaCode}`,
      ],
    );
    await client.query(
      `INSERT INTO franchise.territory_closure (ancestor_id, descendant_id, depth)
       SELECT $1::uuid, $1::uuid, 0
       UNION ALL
       SELECT c.ancestor_id, $1::uuid, c.depth + 1 FROM franchise.territory_closure c
        WHERE c.descendant_id = $2::uuid`,
      [id, input.parentId ?? null],
    );
    await client.query('COMMIT');
    return id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
