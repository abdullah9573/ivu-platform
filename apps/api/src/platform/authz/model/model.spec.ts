import { readFileSync } from 'node:fs';
import { transformer } from '@openfga/syntax-transformer';
import {
  AUTHORIZATION_MODEL,
  AUTHORIZATION_MODEL_DIGEST,
  modelDigest,
  normalizeModel,
} from './authorization-model.js';

// The model-diff test (threat model FGA-2; Milestone 0 task 13). The
// reviewed JSON is a file snapshot of the compiled .fga source: changing
// the model means changing both files in the same reviewed pull request
// (regenerate with `pnpm --filter @ivu/api exec vitest run
// src/platform/authz/model/model.spec.ts -u`, then review the JSON diff).
// In CI, snapshots are never written, so an unreviewed change fails here.

const dsl = readFileSync(new URL('./authorization-model.fga', import.meta.url), 'utf8');

describe('authorization model (FGA-2)', () => {
  it('matches the reviewed JSON snapshot of authorization-model.fga', async () => {
    const compiled = transformer.transformDSLToJSONObject(dsl);

    await expect(`${JSON.stringify(compiled, null, 2)}\n`).toMatchFileSnapshot(
      './authorization-model.json',
    );
    expect(modelDigest(compiled)).toBe(AUTHORIZATION_MODEL_DIGEST);
  });

  it('gives a different digest for any change to a relation', () => {
    const changed = structuredClone(AUTHORIZATION_MODEL);
    const tenant = changed.type_definitions.find((type) => type.type === 'tenant');
    // A franchise grant that reaches its parent: the escalation FGA-2 names.
    tenant!.relations!['acts_here'] = { computedUserset: { relation: 'acts_down' } };

    expect(modelDigest(changed)).not.toBe(AUTHORIZATION_MODEL_DIGEST);
  });

  it('ignores the empty fields OpenFGA adds when it returns a model', () => {
    const returned = structuredClone(AUTHORIZATION_MODEL) as unknown as {
      conditions: Record<string, { metadata?: null; parameters: Record<string, object> }>;
    };
    for (const condition of Object.values(returned.conditions)) {
      condition.metadata = null;
      for (const parameter of Object.values(condition.parameters)) {
        if (!('generic_types' in parameter)) Object.assign(parameter, { generic_types: [] });
      }
    }

    expect(modelDigest(returned as never)).toBe(AUTHORIZATION_MODEL_DIGEST);
    expect(normalizeModel({ a: null, b: [], c: {}, d: '' })).toBeUndefined();
  });

  it('keeps break-glass grants out of inheritance and caps them at 24 hours (TEN-05)', () => {
    expect(dsl).toMatch(
      /define acts_down: \[grant#holder with role_permits\] or acts_down from parent/,
    );
    expect(dsl).toMatch(/valid_until - valid_from <= duration\("24h"\)/);
  });
});
