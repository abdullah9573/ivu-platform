import {
  diffTuples,
  expectedTuples,
  isModuleOwnedTuple,
  isOwnedTuple,
  MODULE_OWNED_TUPLE_TYPES,
  tuplesForGrant,
  type GrantFact,
} from './tuples.js';

const PERSON = '01900000-0000-7000-8000-0000000000a1';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const PARENT = '01900000-0000-7000-8000-0000000000b0';
const GRANT = '01900000-0000-7000-8000-0000000000c1';
const SECTION = '01900000-0000-7000-8000-0000000000d1';

const FACT: GrantFact = {
  grantId: GRANT,
  personId: PERSON,
  tenantId: TENANT,
  kind: 'standard',
  inheritsDown: true,
  scopeObjectType: null,
  scopeObjectId: null,
  validFrom: new Date('2026-12-01T00:00:00Z'),
  validUntil: null,
  permissions: ['core.session.revoke', 'core.membership.manage'],
};

function tuples(fact: GrantFact) {
  const result = tuplesForGrant(fact);
  if ('skipped' in result) throw new Error(result.skipped);
  return result.tuples;
}

describe('tuple generation (D16, FGA-1)', () => {
  it('binds an inheriting role to acts_down with its sorted permissions and an open window', () => {
    expect(tuples(FACT)).toEqual([
      {
        user: `person:${PERSON}`,
        relation: 'holder',
        object: `grant:${GRANT}`,
        condition: {
          name: 'grant_active',
          context: {
            grant_id: GRANT,
            valid_from: '2026-12-01T00:00:00.000Z',
            valid_until: '9999-12-31T00:00:00Z',
          },
        },
      },
      {
        user: `grant:${GRANT}#holder`,
        relation: 'acts_down',
        object: `tenant:${TENANT}`,
        condition: {
          name: 'role_permits',
          context: { role_permissions: ['core.membership.manage', 'core.session.revoke'] },
        },
      },
    ]);
  });

  it('binds a role that does not inherit only to its own tenant (acts_here)', () => {
    expect(tuples({ ...FACT, inheritsDown: false })[1]).toMatchObject({
      relation: 'acts_here',
      object: `tenant:${TENANT}`,
    });
  });

  it('never lets a break-glass grant inherit down, even on an inheriting role (TEN-05)', () => {
    const [holder, binding] = tuples({
      ...FACT,
      kind: 'break_glass',
      validUntil: new Date('2026-12-01T12:00:00Z'),
    });
    expect(holder).toMatchObject({
      object: `break_glass_grant:${GRANT}`,
      condition: { name: 'break_glass_active' },
    });
    expect(binding).toMatchObject({
      user: `break_glass_grant:${GRANT}#holder`,
      relation: 'acts_here',
    });
  });

  it('refuses a break-glass grant without an end or with an object scope', () => {
    expect(tuplesForGrant({ ...FACT, kind: 'break_glass' })).toEqual({
      skipped: 'break_glass_without_end',
    });
    expect(
      tuplesForGrant({
        ...FACT,
        kind: 'break_glass',
        validUntil: new Date('2026-12-01T12:00:00Z'),
        scopeObjectType: 'section',
        scopeObjectId: SECTION,
      }),
    ).toEqual({ skipped: 'break_glass_with_object_scope' });
  });

  it('binds an object-scoped grant to the object, not the tenant (D16)', () => {
    expect(
      tuples({
        ...FACT,
        scopeObjectType: 'section',
        scopeObjectId: SECTION,
        inheritsDown: false,
      })[1],
    ).toMatchObject({ relation: 'acts_on_object', object: `section:${SECTION}` });
  });

  it('refuses identifiers that are not UUIDs and unknown object types', () => {
    expect(tuplesForGrant({ ...FACT, personId: 'person:other' })).toEqual({
      skipped: 'invalid_identifier',
    });
    expect(tuplesForGrant({ ...FACT, scopeObjectType: 'course', scopeObjectId: SECTION })).toEqual({
      skipped: 'unknown_object_scope_type',
    });
  });

  it('writes no binding for a role without permissions', () => {
    expect(tuples({ ...FACT, permissions: [] })).toHaveLength(1);
  });

  it('adds parent tuples for the tree and reports skipped facts', () => {
    const result = expectedTuples(
      [FACT, { ...FACT, grantId: '01900000-0000-7000-8000-0000000000c2', kind: 'break_glass' }],
      [{ parentId: PARENT, childId: TENANT }],
    );
    expect(result.tuples[0]).toEqual({
      user: `tenant:${PARENT}`,
      relation: 'parent',
      object: `tenant:${TENANT}`,
    });
    expect(result.tuples).toHaveLength(3);
    expect(result.skipped).toEqual([
      { grantId: '01900000-0000-7000-8000-0000000000c2', reason: 'break_glass_without_end' },
    ]);
  });

  it('reports a break-glass grant on an inheriting role as narrowed to its tenant (D-N3)', () => {
    const result = expectedTuples(
      [{ ...FACT, kind: 'break_glass', validUntil: new Date('2026-12-01T12:00:00Z') }],
      [],
    );
    expect(result.narrowed).toEqual([GRANT]);
    expect(expectedTuples([FACT], []).narrowed).toEqual([]);
  });

  it('never syncs an offering or section tenant tuple, so the drift check deletes one (task 22)', () => {
    // No route checks the course_offering or section object types yet
    // (milestone rule "Object scopes need their tuples first"): a tuple that
    // binds another tenant's offering or section to a tenant is foreign.
    for (const type of ['course_offering', 'section']) {
      const tuple = {
        user: `tenant:${TENANT}`,
        relation: 'tenant',
        object: `${type}:${SECTION}`,
      };
      expect(isModuleOwnedTuple(tuple)).toBe(false);
      expect(isOwnedTuple(tuple)).toBe(false);
    }
  });

  it('lists no module-owned tuple type in Milestone 0 (review P2)', () => {
    expect(MODULE_OWNED_TUPLE_TYPES).toEqual([]);
    expect(
      isModuleOwnedTuple({
        user: `tenant:${TENANT}`,
        relation: 'tenant',
        object: `section:${SECTION}`,
      }),
    ).toBe(false);
  });

  it('owns the tree, holder and binding tuples, never an object-to-tenant tuple (review N2)', () => {
    for (const tuple of tuples(FACT)) expect(isOwnedTuple(tuple)).toBe(true);
    expect(
      isOwnedTuple({ user: `tenant:${TENANT}`, relation: 'tenant', object: `section:${SECTION}` }),
    ).toBe(false);
    expect(
      isOwnedTuple({ user: `tenant:${PARENT}`, relation: 'parent', object: `tenant:${TENANT}` }),
    ).toBe(true);
  });
});

describe('tuple diff', () => {
  it('finds missing and extra tuples, and treats a changed condition as both', () => {
    const expected = tuples(FACT);
    const stale = {
      ...expected[1]!,
      condition: { name: 'role_permits', context: { role_permissions: ['sis.record.manage'] } },
    };
    const foreign = { user: `person:${PERSON}`, relation: 'holder', object: 'grant:x' };

    const { missing, extra } = diffTuples(expected, [expected[0]!, stale, foreign]);

    expect(missing).toEqual([expected[1]]);
    expect(extra).toEqual([stale, foreign]);
  });

  it('ignores key order inside condition contexts', () => {
    const expected = tuples(FACT);
    const reordered = expected.map((tuple) => ({
      ...tuple,
      condition: {
        name: tuple.condition!.name,
        context: Object.fromEntries(Object.entries(tuple.condition!.context).reverse()),
      },
    }));

    expect(diffTuples(expected, reordered)).toEqual({ missing: [], extra: [] });
  });
});
