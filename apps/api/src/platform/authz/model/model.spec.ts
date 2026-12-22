import { readFileSync } from 'node:fs';
import { transformer } from '@openfga/syntax-transformer';
import {
  AUTHORIZATION_MODEL,
  AUTHORIZATION_MODEL_DIGEST,
  modelDigest,
  normalizeModel,
} from './authorization-model.js';
import {
  ACCESS_CONTROL_MODEL,
  ACCESS_CONTROL_MODEL_DIGEST,
  accessControlGrants,
} from './access-control-model.js';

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

const accessControlDsl = readFileSync(
  new URL('./access-control-model.fga', import.meta.url),
  'utf8',
);

type Rewrite = {
  readonly this?: object;
  readonly computedUserset?: { readonly relation: string };
  readonly tupleToUserset?: object;
  readonly union?: { readonly child: readonly Rewrite[] };
};

/** The relations a rewrite reaches directly (`this` counts as itself). */
function reached(rewrite: Rewrite, self: string): string[] {
  if (rewrite.this !== undefined) return [self];
  if (rewrite.computedUserset !== undefined) return [rewrite.computedUserset.relation];
  if (rewrite.tupleToUserset !== undefined) return ['<from parent>'];
  return (rewrite.union?.child ?? []).flatMap((child) => reached(child, self));
}

describe('access control model (FGA-1)', () => {
  it('matches the reviewed JSON snapshot of access-control-model.fga', async () => {
    const compiled = transformer.transformDSLToJSONObject(accessControlDsl);

    await expect(`${JSON.stringify(compiled, null, 2)}\n`).toMatchFileSnapshot(
      './access-control-model.json',
    );
    expect(modelDigest(compiled)).toBe(ACCESS_CONTROL_MODEL_DIGEST);
  });

  it('lets only writer call Write and only model_writer write models', () => {
    const store = ACCESS_CONTROL_MODEL.type_definitions.find((type) => type.type === 'store');
    const relations = store!.relations as Record<string, Rewrite>;
    const via = (relation: string) => reached(relations[relation]!, relation).sort();

    expect(via('can_call_write')).toEqual(['writer']);
    expect(via('can_call_write_authorization_models')).toEqual(['model_writer']);
    expect(via('can_call_check')).toEqual(['reader']);
    expect(via('can_call_list_objects')).toEqual(['reader']);
    // reader and model_writer never imply writer, and writer never implies
    // model_writer: the API cannot write tuples, the worker cannot write models.
    expect(via('reader')).toEqual(['admin', 'reader']);
    expect(via('writer')).toEqual(['admin', 'writer']);
    expect(via('model_writer')).toEqual(['admin', 'model_writer']);
  });

  it('grants each client only its own role, and nobody admin', () => {
    const grants = accessControlGrants('01JTESTSTORE0000000000000A', {
      api: 'ivu-openfga-api',
      sync: 'ivu-openfga-sync',
      deploy: 'ivu-openfga-deploy',
    });

    expect(grants.map((grant) => `${grant.user} ${grant.relation} ${grant.object}`)).toEqual([
      'application:ivu-openfga-api reader store:01JTESTSTORE0000000000000A',
      'application:ivu-openfga-sync reader store:01JTESTSTORE0000000000000A',
      'application:ivu-openfga-sync writer store:01JTESTSTORE0000000000000A',
      'application:ivu-openfga-deploy model_writer store:01JTESTSTORE0000000000000A',
    ]);
  });

  it('refuses one client in two roles', () => {
    expect(() =>
      accessControlGrants('01JTESTSTORE0000000000000A', {
        api: 'same',
        sync: 'ivu-openfga-sync',
        deploy: 'same',
      }),
    ).toThrow(/three different clients/);
  });
});
