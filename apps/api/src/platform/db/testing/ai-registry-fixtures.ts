import { createHash } from 'node:crypto';
import type pg from 'pg';

// Agent registry fixtures (Milestone 2 task 18a), written as the table owner
// through the lifecycle the triggers enforce: no app role writes the
// registry until the HQ routes of task 18b. All people are fake ids.

/** Fake people of the registry fixtures: a preparer and the two approvers (Q-14). */
export const REGISTRY_PEOPLE = {
  preparer: '019b2a00-0000-7000-8000-00000000a001',
  academicReviewer: '019b2a00-0000-7000-8000-00000000a002',
  governanceLead: '019b2a00-0000-7000-8000-00000000a003',
} as const;

/** A new agent configuration of `kind`; returns its id. */
export async function createAgentConfig(owner: pg.Client, kind: string): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO ai.agent_configs (kind, name, created_by) VALUES ($1, $2, $3) RETURNING id`,
    [kind, `Fixture ${kind}`, REGISTRY_PEOPLE.preparer],
  );
  return rows[0]!.id;
}

/** A draft version of a configuration, with an optional fixed id; returns its id. */
export async function createDraftVersion(
  owner: pg.Client,
  configId: string,
  options: { id?: string; versionNo?: number; modelId?: string } = {},
): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO ai.agent_config_versions (id, agent_config_id, version_no, provider, model_id,
       prompt_template_sha256, prepared_by)
     VALUES (COALESCE($1::uuid, app.uuidv7()), $2, $3, 'fake', $4, $5, $6) RETURNING id`,
    [
      options.id ?? null,
      configId,
      options.versionNo ?? 1,
      options.modelId ?? 'fake-tutor-1',
      createHash('sha256').update(configId).digest(),
      REGISTRY_PEOPLE.preparer,
    ],
  );
  return rows[0]!.id;
}

/** The current content revision of a version, as an evaluation run reads it at its start. */
export async function contentRevision(owner: pg.Client, versionId: string): Promise<number> {
  const { rows } = await owner.query<{ content_revision: number }>(
    `SELECT content_revision FROM ai.agent_config_versions WHERE id = $1`,
    [versionId],
  );
  return rows[0]!.content_revision;
}

/** Records an evaluation result of a version, for the revision it ran on (the current one by default). */
export async function recordEvaluation(
  owner: pg.Client,
  versionId: string,
  passed: boolean,
  revision?: number,
) {
  await owner.query(
    `INSERT INTO ai.evaluations (agent_config_version_id, dataset_version, metrics, passed,
       content_revision, recorded_by)
     VALUES ($1, 'synthetic-1', '{"factuality": 0.97}', $2, $3, $4)`,
    [
      versionId,
      passed,
      revision ?? (await contentRevision(owner, versionId)),
      REGISTRY_PEOPLE.preparer,
    ],
  );
}

/** Records one approval of a version. */
export async function approve(
  owner: pg.Client,
  versionId: string,
  role: 'academic_reviewer' | 'ai_governance_lead',
  person: string,
) {
  await owner.query(
    `INSERT INTO ai.agent_version_approvals (agent_config_version_id, approver_role, approved_by)
     VALUES ($1, $2, $3)`,
    [versionId, role, person],
  );
}

/** Moves a version to `status` (the triggers decide whether it may). */
export async function setStatus(owner: pg.Client, versionId: string, status: string) {
  await owner.query(`UPDATE ai.agent_config_versions SET status = $2 WHERE id = $1`, [
    versionId,
    status,
  ]);
}

/** A version taken the whole lawful way to approved; returns its id. */
export async function approvedVersion(
  owner: pg.Client,
  kind: string,
  options: { id?: string } = {},
): Promise<string> {
  const config = await createAgentConfig(owner, kind);
  const version = await createDraftVersion(owner, config, options);
  await recordEvaluation(owner, version, true);
  await setStatus(owner, version, 'evaluated');
  await approve(owner, version, 'academic_reviewer', REGISTRY_PEOPLE.academicReviewer);
  await approve(owner, version, 'ai_governance_lead', REGISTRY_PEOPLE.governanceLead);
  await setStatus(owner, version, 'approved');
  return version;
}
