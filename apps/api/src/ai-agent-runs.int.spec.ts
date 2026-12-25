import { createHash } from 'node:crypto';
import {
  FakeModelProvider,
  ModelCallError,
  ModelGateway,
  PostgresAgentRegistry,
  PostgresRunStore,
  TenantQuota,
  type IdempotencyStore,
  type QuotaCounter,
} from '@ivu/ai-gateway';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { approvedVersion } from './platform/db/testing/ai-registry-fixtures.js';
import { checkStudentScopeIsolation } from './platform/db/testing/cross-tenant-kit.js';
import { connect, databaseInfo } from './platform/db/testing/test-database.js';

// ai.agent_runs as the AI gateway writes it (Milestone 2 task 17; data
// model 2.10, 2.19.9; D8, D17): app_ai_gateway inserts a run only in the
// tenant and person scope it set, a student run only in the student's own
// session, and nothing else: no read, no change, no delete, and no write to
// any table outside ai ("AI proposes, services decide"). Runs are
// append-only for every role, the owner included. scratch_ai_runs is used
// only by this file; all ids are fake.

const DB = 'scratch_ai_runs';
const TENANT_A = '019b2a00-0000-7000-8000-0000000000a1';
const TENANT_B = '019b2a00-0000-7000-8000-0000000000b1';
const STUDENT = '019b2a00-0000-7000-8000-000000000201';
const OTHER_PERSON = '019b2a00-0000-7000-8000-000000000202';
const VERSION = '019b2a00-0000-7000-8000-000000000301';
const CORRELATION = '019b2a00-0000-7000-8000-000000000401';
const UNAPPROVED = '019b2a00-0000-7000-8000-000000000302';
const TENANT_C = '019b2a00-0000-7000-8000-0000000000c1';

let gateway: pg.Client;
let owner: pg.Client;
let sequence = 0;

/** A fresh UUIDv7 for the current month, so it falls into a made partition. */
function runId(): string {
  sequence += 1;
  const time = Date.now().toString(16).padStart(12, '0');
  const tail = sequence.toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7000-8000-${tail}`;
}

interface RunRow {
  id?: string;
  tenant_id?: string;
  student_id?: string | null;
  person_id?: string | null;
  purpose?: string;
  outcome?: string;
  error_code?: string | null;
  with_payloads?: boolean;
}

/** One INSERT of a run as the caller sees it; returns the id. */
async function insertRun(client: pg.Client, row: RunRow): Promise<string> {
  const id = row.id ?? runId();
  const tenant = row.tenant_id ?? TENANT_A;
  const payloads = row.with_payloads ?? true;
  const hash = createHash('sha256').update(id).digest();
  await client.query(
    `INSERT INTO ai.agent_runs (id, tenant_id, student_id, person_id, agent_config_version_id,
       purpose, caller_client_id, outcome, error_code, provider, model_id, input_s3_key,
       input_sha256, input_bytes, output_s3_key, output_sha256, output_bytes, input_tokens,
       output_tokens, attempts, latency_ms, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'ivu-ai-gateway-caller', $7, $8, 'fake', 'fake-tutor-1',
       $9, $10, 12, $11, $10, 8, 3, 2, $12, 40, $13)`,
    [
      id,
      tenant,
      row.student_id === undefined ? STUDENT : row.student_id,
      row.person_id === undefined ? STUDENT : row.person_id,
      VERSION,
      row.purpose ?? 'tutoring',
      row.outcome ?? 'succeeded',
      row.error_code ?? null,
      payloads ? `ai-runs/${tenant}/${id}/input.json` : null,
      payloads ? hash : null,
      payloads ? `ai-runs/${tenant}/${id}/output.json` : null,
      payloads ? 1 : 0,
      CORRELATION,
    ],
  );
  return id;
}

/** Runs `work` as the gateway in one transaction with the given scope. */
async function asGateway<T>(
  scope: { tenant: string; person: string | null },
  work: () => Promise<T>,
): Promise<T> {
  await gateway.query('BEGIN');
  try {
    await gateway.query(
      `SET LOCAL app.tenant_ids = '{${scope.tenant}}'; ` +
        `SET LOCAL app.person_id = '${scope.person ?? ''}'; ` +
        `SET LOCAL app.service_principal_id = ''; SET LOCAL app.scope_all = 'off'`,
    );
    const result = await work();
    await gateway.query('COMMIT');
    return result;
  } catch (error) {
    await gateway.query('ROLLBACK');
    throw error;
  }
}

/** The SQLSTATE of a refused statement. */
async function sqlState(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'accepted',
    (error: { code?: string }) => error.code ?? 'unknown',
  );
}

/**
 * The partition that holds a run, read as the owner. The parent's FORCE RLS
 * hides rows from the owner too; a child partition has no RLS and no grant
 * but the owner's (D3), so tests read and try changes there.
 */
async function partitionOf(id: string): Promise<string | undefined> {
  const { rows: children } = await owner.query<{ child: string }>(
    `SELECT i.inhrelid::regclass::text AS child FROM pg_catalog.pg_inherits i
      WHERE i.inhparent = 'ai.agent_runs'::regclass ORDER BY 1`,
  );
  for (const { child } of children) {
    const { rowCount } = await owner.query(`SELECT 1 FROM ${child} WHERE id = $1`, [id]);
    if (rowCount === 1) return child;
  }
  return undefined;
}

beforeAll(async () => {
  gateway = await connect('app_ai_gateway', DB);
  owner = await connect('app_migrator', DB);
});

afterAll(async () => {
  await gateway.end();
  await owner.end();
});

describe('ai.agent_runs as the gateway writes it (Milestone 2 task 17)', () => {
  it('accepts a student run in the student session and a service run with no person', async () => {
    const studentRun = await asGateway({ tenant: TENANT_A, person: STUDENT }, () =>
      insertRun(gateway, {}),
    );
    const serviceRun = await asGateway({ tenant: TENANT_A, person: null }, () =>
      insertRun(gateway, { purpose: 'lesson_draft', student_id: null, person_id: null }),
    );
    expect(await partitionOf(studentRun)).toMatch(/^ai\.agent_runs_p/);
    expect(await partitionOf(serviceRun)).toMatch(/^ai\.agent_runs_p/);
  });

  it('refuses a run for a tenant outside the scope (TEN-01)', async () => {
    const state = await sqlState(
      asGateway({ tenant: TENANT_A, person: STUDENT }, () =>
        insertRun(gateway, { tenant_id: TENANT_B }),
      ),
    );
    expect(state).toBe('42501');
  });

  it('refuses a student run outside the student session and a person the scope does not hold', async () => {
    const otherStudent = await sqlState(
      asGateway({ tenant: TENANT_A, person: OTHER_PERSON }, () =>
        insertRun(gateway, { person_id: OTHER_PERSON }),
      ),
    );
    const forgedPerson = await sqlState(
      asGateway({ tenant: TENANT_A, person: null }, () =>
        insertRun(gateway, { purpose: 'lesson_draft', student_id: null, person_id: STUDENT }),
      ),
    );
    expect([otherStudent, forgedPerson]).toEqual(['42501', '42501']);
  });

  it('refuses a tutoring run without a student and a refused run with payloads', async () => {
    const noStudent = await sqlState(
      asGateway({ tenant: TENANT_A, person: null }, () =>
        insertRun(gateway, { student_id: null, person_id: null }),
      ),
    );
    const refusedWithPayload = await sqlState(
      asGateway({ tenant: TENANT_A, person: STUDENT }, () =>
        insertRun(gateway, { outcome: 'refused', error_code: 'quota_exceeded' }),
      ),
    );
    expect([noStudent, refusedWithPayload]).toEqual(['23514', '23514']);
  });

  it('gives the gateway no read, change or delete, and no write outside ai', async () => {
    const scope = { tenant: TENANT_A, person: STUDENT };
    const states = [
      await sqlState(asGateway(scope, () => gateway.query('SELECT id FROM ai.agent_runs'))),
      await sqlState(
        asGateway(scope, () => gateway.query("UPDATE ai.agent_runs SET outcome = 'failed'")),
      ),
      await sqlState(asGateway(scope, () => gateway.query('DELETE FROM ai.agent_runs'))),
      await sqlState(
        asGateway(scope, () =>
          gateway.query(
            "INSERT INTO core.tenants (id, name) VALUES ('019b2a00-0000-7000-8000-0000000000c1', 'x')",
          ),
        ),
      ),
    ];
    expect(states).toEqual(['42501', '42501', '42501', '42501']);
  });

  it('keeps runs append-only for the owner too, partitions included (D8)', async () => {
    const id = await asGateway({ tenant: TENANT_A, person: STUDENT }, () => insertRun(gateway, {}));
    const child = await partitionOf(id);
    expect(child).toBeDefined();
    const states = [
      await sqlState(owner.query(`UPDATE ${child} SET outcome = 'failed' WHERE id = $1`, [id])),
      await sqlState(owner.query(`DELETE FROM ${child} WHERE id = $1`, [id])),
      await sqlState(owner.query('TRUNCATE ai.agent_runs')),
      await sqlState(owner.query(`TRUNCATE ${child}`)),
    ];
    expect(states.every((state) => state !== 'accepted')).toBe(true);
    expect(await partitionOf(id)).toBe(child);
  });
});

/** In-memory quota counter and idempotency keys for the real call path. */
function memoryParts(): { counter: QuotaCounter; idempotency: IdempotencyStore } {
  const counts = new Map<string, number>();
  const keys = new Set<string>();
  return {
    counter: {
      add: (key, amount) => {
        counts.set(key, (counts.get(key) ?? 0) + amount);
        return Promise.resolve(counts.get(key)!);
      },
      read: (key) => Promise.resolve(counts.get(key) ?? 0),
    },
    idempotency: {
      claim: (scope) => {
        if (keys.has(scope)) return Promise.resolve({ status: 'in_progress' as const });
        keys.add(scope);
        return Promise.resolve({ status: 'claimed' as const });
      },
      complete: () => Promise.resolve(),
      release: (scope) => {
        keys.delete(scope);
        return Promise.resolve();
      },
    },
  };
}

describe('the gateway call path on the real run store and registry (Milestone 2 tasks 17, 18a)', () => {
  let pool: pg.Pool;
  let gatewayFor: (
    provider?: FakeModelProvider | { code: string; complete: () => Promise<never> },
  ) => ModelGateway;

  beforeAll(async () => {
    // The approved tutor version every call below pins, taken the lawful
    // way through the registry lifecycle (task 18a).
    await approvedVersion(owner, 'tutor', { id: VERSION });
    const info = databaseInfo();
    pool = new pg.Pool({
      host: info.host,
      port: info.port,
      user: 'app_ai_gateway',
      password: info.loginPassword,
      database: DB,
      max: 2,
    });
    gatewayFor = (provider = new FakeModelProvider()) => {
      const { counter, idempotency } = memoryParts();
      return new ModelGateway({
        registry: new PostgresAgentRegistry(pool),
        providers: new Map([['fake', provider]]),
        quota: new TenantQuota(counter, { callsPerMinute: 100, tokensPerDay: 1_000_000 }),
        idempotency,
        payloads: { put: () => Promise.resolve() },
        runs: new PostgresRunStore(pool),
        providerPolicy: { timeoutMs: 2_000, maxAttempts: 1 },
      });
    };
  });

  afterAll(async () => {
    await pool.end();
  });

  const request = (agentConfigVersionId = VERSION) => ({
    tenantId: TENANT_C,
    personId: STUDENT,
    studentId: STUDENT,
    purpose: 'tutoring' as const,
    agentConfigVersionId,
    conversationId: null,
    messages: [{ role: 'user' as const, content: 'What is a fraction?' }],
    redactTerms: [],
    maxOutputTokens: 64,
  });
  const call = (idempotencyKey: string, version?: string) => ({
    caller: { clientId: 'ivu-ai-gateway-caller' },
    request: request(version),
    idempotencyKey,
    correlationId: CORRELATION,
  });

  /** The stored row of a run, read from its partition as the owner. */
  async function storedRun(id: string) {
    const child = await partitionOf(id);
    const { rows } = await owner.query<{
      outcome: string;
      error_code: string | null;
      tenant_id: string;
      attempts: number;
      input_s3_key: string | null;
      output_s3_key: string | null;
    }>(
      `SELECT outcome, error_code, tenant_id, attempts, input_s3_key, output_s3_key
         FROM ${child} WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  /** The newest run of TENANT_C, read as the owner from every partition. */
  async function newestRunId(): Promise<string> {
    const { rows: children } = await owner.query<{ child: string }>(
      `SELECT i.inhrelid::regclass::text AS child FROM pg_catalog.pg_inherits i
        WHERE i.inhparent = 'ai.agent_runs'::regclass`,
    );
    const ids: string[] = [];
    for (const { child } of children) {
      const { rows } = await owner.query<{ id: string }>(
        `SELECT id::text AS id FROM ${child} WHERE tenant_id = $1`,
        [TENANT_C],
      );
      ids.push(...rows.map((row) => row.id));
    }
    return ids.sort().at(-1)!;
  }

  it('writes a succeeded run with both payload keys', async () => {
    const response = await gatewayFor().call(call('db-key-00000001'));
    expect(await storedRun(response.runId)).toEqual({
      outcome: 'succeeded',
      error_code: null,
      tenant_id: TENANT_C,
      attempts: 1,
      input_s3_key: `ai-runs/${TENANT_C}/${response.runId}/input.json`,
      output_s3_key: `ai-runs/${TENANT_C}/${response.runId}/output.json`,
    });
  });

  it('writes a refused run without payloads', async () => {
    const error = await gatewayFor()
      .call(call('db-key-00000002', UNAPPROVED))
      .catch((caught: unknown) => caught);
    expect((error as ModelCallError).code).toBe('agent_config_not_approved');
    expect(await storedRun(await newestRunId())).toMatchObject({
      outcome: 'refused',
      error_code: 'agent_config_not_approved',
      attempts: 0,
      input_s3_key: null,
      output_s3_key: null,
    });
  });

  it('writes a failed run with the prompt key and no answer', async () => {
    const failing = { code: 'fake', complete: () => Promise.reject(new Error('down')) };
    const error = await gatewayFor(failing)
      .call(call('db-key-00000003'))
      .catch((caught: unknown) => caught);
    expect((error as ModelCallError).code).toBe('provider_failed');
    expect(await storedRun(await newestRunId())).toMatchObject({
      outcome: 'failed',
      error_code: 'provider_failed',
      attempts: 1,
      output_s3_key: null,
    });
  });
});

describe('ai.agent_runs behind the student-scope wall for every login role (DM-6)', () => {
  const LINKED = STUDENT;
  const AT_B = OTHER_PERSON;

  beforeAll(async () => {
    // Rows for both students and for both tenants, written the only way
    // there is: as the gateway, each in its own scope.
    await asGateway({ tenant: TENANT_A, person: LINKED }, () => insertRun(gateway, {}));
    await asGateway({ tenant: TENANT_A, person: AT_B }, () =>
      insertRun(gateway, { student_id: AT_B, person_id: AT_B }),
    );
    for (const tenant of [TENANT_A, TENANT_B]) {
      await asGateway({ tenant, person: null }, () =>
        insertRun(gateway, {
          tenant_id: tenant,
          purpose: 'lesson_draft',
          student_id: null,
          person_id: null,
        }),
      );
    }
  });

  it('lets no login role read, change or plant a run outside its scope', async () => {
    const planted = (tenant: string, student: string | null) => sql`
      INSERT INTO ai.agent_runs (id, tenant_id, student_id, person_id, agent_config_version_id,
        purpose, caller_client_id, outcome, error_code, attempts, latency_ms, correlation_id)
      VALUES (${runId()}::uuid, ${tenant}::uuid, ${student}::uuid, NULL, ${VERSION}::uuid,
        ${student === null ? 'lesson_draft' : 'tutoring'}, 'ivu-ai-gateway-caller', 'refused',
        'planted', 0, 0, ${CORRELATION}::uuid)`;
    expect(
      await checkStudentScopeIsolation({
        database: DB,
        table: 'ai.agent_runs',
        tenantColumn: 'tenant_id',
        franchise: {
          tenantIds: [TENANT_A],
          linked: LINKED,
          unlinked: [AT_B],
          otherTenant: TENANT_B,
        },
        self: { student: LINKED, other: AT_B },
        readers: [],
        updateColumn: 'outcome',
        updateValue: sql`'failed'`,
        insertProbe: (student) => planted(TENANT_A, student),
        insertTenantProbe: (tenant) => planted(tenant, null),
      }),
    ).toEqual([]);
  });
});
