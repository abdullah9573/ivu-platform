import { PostgresAgentRegistry } from '@ivu/ai-gateway';
import pg from 'pg';
import { HQ_TENANT_ID } from './platform/db/hq-tenant.js';
import {
  approve,
  approvedVersion,
  contentRevision,
  createAgentConfig,
  createDraftVersion,
  recordEvaluation,
  REGISTRY_PEOPLE,
  setStatus,
} from './platform/db/testing/ai-registry-fixtures.js';
import { connect, databaseInfo } from './platform/db/testing/test-database.js';

// The AI agent registry and its lifecycle (Milestone 2 task 18a; SRS 18
// draft -> evaluated -> approved -> retired; AI-TEACH-01, OPS-07, Q-14).
// The rules hold in the database for every writer, here the table owner:
// approval only after a passed evaluation and by two different people who
// are not the preparer, no change once approved, no way back from retired.
// The gateway reads only through ai.callable_agent_version(), here through
// the real PostgresAgentRegistry as app_ai_gateway. scratch_ai_registry is
// used only by this file; all ids are fake.

const DB = 'scratch_ai_registry';
const FRANCHISE = '019b2a00-0000-7000-8000-0000000000f1';

let owner: pg.Client;
let gateway: pg.Pool;
let registry: PostgresAgentRegistry;

/** The SQLSTATE of a refused statement, or 'accepted'. */
async function sqlState(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'accepted',
    (error: { code?: string }) => error.code ?? 'unknown',
  );
}

beforeAll(async () => {
  owner = await connect('app_migrator', DB);
  const info = databaseInfo();
  gateway = new pg.Pool({
    host: info.host,
    port: info.port,
    user: 'app_ai_gateway',
    password: info.loginPassword,
    database: DB,
    max: 1,
  });
  registry = new PostgresAgentRegistry(gateway);
});

afterAll(async () => {
  await gateway.end();
  await owner.end();
});

describe('agent version lifecycle (task 18a, SRS 18)', () => {
  it('starts every version as a draft', async () => {
    const config = await createAgentConfig(owner, 'tutor');
    const state = await sqlState(
      owner.query(
        `INSERT INTO ai.agent_config_versions (agent_config_id, version_no, provider, model_id,
           prompt_template_sha256, prepared_by, status)
         VALUES ($1, 1, 'fake', 'm', decode(repeat('ab', 32), 'hex'), $2, 'approved')`,
        [config, REGISTRY_PEOPLE.preparer],
      ),
    );
    expect(state).toBe('23514');
  });

  it('evaluates a version only after a passed evaluation', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    await recordEvaluation(owner, version, false);
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('42501');
    await recordEvaluation(owner, version, true);
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('accepted');
  });

  it('approves only with both approvals of two different people, never the preparer (Q-14)', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    expect(
      await sqlState(
        approve(owner, version, 'academic_reviewer', REGISTRY_PEOPLE.academicReviewer),
      ),
    ).toBe('42501'); // a draft is not approved
    await recordEvaluation(owner, version, true);
    await setStatus(owner, version, 'evaluated');
    expect(await sqlState(setStatus(owner, version, 'approved'))).toBe('42501');
    expect(
      await sqlState(approve(owner, version, 'academic_reviewer', REGISTRY_PEOPLE.preparer)),
    ).toBe('42501');
    await approve(owner, version, 'academic_reviewer', REGISTRY_PEOPLE.academicReviewer);
    expect(
      await sqlState(
        approve(owner, version, 'ai_governance_lead', REGISTRY_PEOPLE.academicReviewer),
      ),
    ).toBe('23505'); // the same person twice
    expect(await sqlState(setStatus(owner, version, 'approved'))).toBe('42501');
    await approve(owner, version, 'ai_governance_lead', REGISTRY_PEOPLE.governanceLead);
    expect(await sqlState(setStatus(owner, version, 'approved'))).toBe('accepted');
  });

  it('never changes an approved version, its tools or its sources (AI-TEACH-01, OPS-07)', async () => {
    const version = await approvedVersion(owner, 'tutor');
    const states = [
      await sqlState(
        owner.query(`UPDATE ai.agent_config_versions SET model_id = 'other' WHERE id = $1`, [
          version,
        ]),
      ),
      await sqlState(
        owner.query(
          `INSERT INTO ai.agent_config_tools (agent_config_version_id, tool_code, requires_approval)
           VALUES ($1, 'escalate', true)`,
          [version],
        ),
      ),
      await sqlState(
        owner.query(
          `INSERT INTO ai.agent_config_sources (agent_config_version_id, content_asset_id, approved_by)
           VALUES ($1, '019b2a00-0000-7000-8000-00000000c001', $2)`,
          [version, REGISTRY_PEOPLE.academicReviewer],
        ),
      ),
      await sqlState(owner.query(`DELETE FROM ai.agent_config_versions WHERE id = $1`, [version])),
      await sqlState(
        owner.query(`UPDATE ai.agent_config_versions SET status = 'draft' WHERE id = $1`, [
          version,
        ]),
      ),
    ];
    expect(states).toEqual(['42501', '42501', '42501', '42501', '42501']);
  });

  it('retires a version for good, and keeps evaluations and approvals append-only (D8)', async () => {
    const version = await approvedVersion(owner, 'tutor');
    await setStatus(owner, version, 'retired');
    const states = [
      await sqlState(setStatus(owner, version, 'approved')),
      await sqlState(
        owner.query(`DELETE FROM ai.evaluations WHERE agent_config_version_id = $1`, [version]),
      ),
      await sqlState(
        owner.query(
          `UPDATE ai.agent_version_approvals SET approved_by = $2 WHERE agent_config_version_id = $1`,
          [version, REGISTRY_PEOPLE.preparer],
        ),
      ),
      await sqlState(recordEvaluation(owner, version, true)),
    ];
    expect(states).toEqual(['42501', '42501', '42501', '42501']);
  });

  it('counts only a passed evaluation of the current content (commit review)', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    await recordEvaluation(owner, version, true);
    await owner.query(`UPDATE ai.agent_config_versions SET model_id = 'other' WHERE id = $1`, [
      version,
    ]);
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('42501');
    await recordEvaluation(owner, version, true);
    await owner.query(
      `INSERT INTO ai.agent_config_tools (agent_config_version_id, tool_code, requires_approval)
       VALUES ($1, 'escalate', true)`,
      [version],
    );
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('42501');
    await recordEvaluation(owner, version, true);
    await recordEvaluation(owner, version, false);
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('42501');
    await recordEvaluation(owner, version, true);
    expect(await sqlState(setStatus(owner, version, 'evaluated'))).toBe('accepted');
  });

  it('refuses an evaluation of content that changed since its run started', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    const started = await contentRevision(owner, version);
    await owner.query(`UPDATE ai.agent_config_versions SET model_id = 'changed' WHERE id = $1`, [
      version,
    ]);
    expect(await sqlState(recordEvaluation(owner, version, true, started))).toBe('42501');
    expect(await sqlState(recordEvaluation(owner, version, true, started + 1))).toBe('accepted');
  });

  it('refuses an approval after a later failed evaluation', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    await recordEvaluation(owner, version, true);
    await setStatus(owner, version, 'evaluated');
    await approve(owner, version, 'academic_reviewer', REGISTRY_PEOPLE.academicReviewer);
    await approve(owner, version, 'ai_governance_lead', REGISTRY_PEOPLE.governanceLead);
    await recordEvaluation(owner, version, false);
    expect(await sqlState(setStatus(owner, version, 'approved'))).toBe('42501');
  });

  it('never lets a writer move the content revision or the course itself', async () => {
    const config = await createAgentConfig(owner, 'tutor');
    const version = await createDraftVersion(owner, config);
    const states = [
      await sqlState(
        owner.query(`UPDATE ai.agent_config_versions SET content_revision = 9 WHERE id = $1`, [
          version,
        ]),
      ),
      await sqlState(
        owner.query(
          `UPDATE ai.agent_configs SET course_version_id = '019b2a00-0000-7000-8000-00000000c0c0' WHERE id = $1`,
          [config],
        ),
      ),
      await sqlState(owner.query('TRUNCATE ai.agent_config_tools')),
      await sqlState(owner.query('TRUNCATE ai.agent_config_sources')),
    ];
    expect(states).toEqual(['42501', '42501', '42501', '42501']);
  });

  it('gives franchise and API roles no write on the registry (OPS-07)', async () => {
    for (const role of ['app_api', 'app_worker', 'app_api_hq'] as const) {
      const client = await connect(role, DB);
      try {
        const states = [
          await sqlState(
            client.query(
              `INSERT INTO ai.agent_configs (kind, name, created_by) VALUES ('tutor', 'x', $1)`,
              [REGISTRY_PEOPLE.preparer],
            ),
          ),
          await sqlState(client.query(`UPDATE ai.agent_config_versions SET model_id = 'x'`)),
        ];
        expect([role, states]).toEqual([role, ['42501', '42501']]);
      } finally {
        await client.end();
      }
    }
  });

  it('lets tools and sources change while the version is a draft', async () => {
    const version = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    await owner.query(
      `INSERT INTO ai.agent_config_tools (agent_config_version_id, tool_code, requires_approval)
       VALUES ($1, 'escalate', true)`,
      [version],
    );
    expect(
      await sqlState(
        owner.query(`DELETE FROM ai.agent_config_tools WHERE agent_config_version_id = $1`, [
          version,
        ]),
      ),
    ).toBe('accepted');
  });
});

describe('the gateway read of the registry (task 18a)', () => {
  it('answers an approved version with its pinned model, for its agent purpose only', async () => {
    const version = await approvedVersion(owner, 'tutor');
    expect(await registry.findCallable(version, 'tutoring', FRANCHISE)).toEqual({
      id: version,
      provider: 'fake',
      modelId: 'fake-tutor-1',
      purposeAllowed: true,
      contentRevision: 1,
    });
    expect(await registry.findCallable(version, 'advising', FRANCHISE)).toMatchObject({
      purposeAllowed: false,
    });
  });

  it('answers nothing for a draft, a retired or an unknown version outside an HQ evaluation', async () => {
    const draft = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    const retired = await approvedVersion(owner, 'tutor');
    await setStatus(owner, retired, 'retired');
    expect(await registry.findCallable(draft, 'tutoring', FRANCHISE)).toBeNull();
    expect(await registry.findCallable(draft, 'evaluation', FRANCHISE)).toBeNull();
    expect(await registry.findCallable(retired, 'tutoring', FRANCHISE)).toBeNull();
    expect(await registry.findCallable(retired, 'evaluation', HQ_TENANT_ID)).toBeNull();
    expect(
      await registry.findCallable('019b2a00-0000-7000-8000-00000000dead', 'tutoring', FRANCHISE),
    ).toBeNull();
  });

  it('never lets an approved version be called for an evaluation outside HQ', async () => {
    const version = await approvedVersion(owner, 'tutor');
    expect(await registry.findCallable(version, 'evaluation', FRANCHISE)).toMatchObject({
      purposeAllowed: false,
    });
    expect(await registry.findCallable(version, 'evaluation', HQ_TENANT_ID)).toMatchObject({
      purposeAllowed: true,
    });
  });

  it('lets a draft be called for an evaluation run on the HQ tenant (task 43)', async () => {
    const draft = await createDraftVersion(owner, await createAgentConfig(owner, 'tutor'));
    expect(await registry.findCallable(draft, 'evaluation', HQ_TENANT_ID)).toMatchObject({
      purposeAllowed: true,
    });
  });

  it('gives the gateway role no grant on any registry table', async () => {
    const client = await gateway.connect();
    try {
      for (const table of [
        'ai.agent_configs',
        'ai.agent_config_versions',
        'ai.agent_config_tools',
        'ai.agent_config_sources',
        'ai.evaluations',
        'ai.agent_version_approvals',
      ]) {
        expect([table, await sqlState(client.query(`SELECT 1 FROM ${table} LIMIT 1`))]).toEqual([
          table,
          '42501',
        ]);
      }
    } finally {
      client.release();
    }
  });
});
