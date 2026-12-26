import { readFileSync } from 'node:fs';
import path from 'node:path';
import { can, isTenantType, meFromResponse, parseMeResponse, type MeResponse } from './identity';
import { canApply, homeFor, membershipsFor, navFor, safeNext } from './portals';

const HQ = '00000000-0000-4000-8000-0000000000a1';
const FRANCHISE = '00000000-0000-4000-8000-0000000000b1';
const OFFERING = '00000000-0000-4000-8000-0000000000c1';

const response = (access: MeResponse['access']): MeResponse => ({
  personId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Example Person',
  memberships: [],
  access,
});

describe('menus from GET /v1/me (task 37)', () => {
  it('groups the codes of every place of one tenant into one membership', () => {
    const me = meFromResponse(
      response([
        {
          tenantId: FRANCHISE,
          appliesTo: 'tenant',
          object: null,
          permissions: ['admissions.lead.manage'],
        },
        {
          tenantId: FRANCHISE,
          appliesTo: 'subtree',
          object: null,
          permissions: ['franchise.dashboard.read'],
        },
      ]),
      new Map([[FRANCHISE, { name: 'Example Franchise', type: 'franchise' }]]),
    );
    expect(me.memberships).toHaveLength(1);
    expect(me.memberships[0]).toMatchObject({
      tenantId: FRANCHISE,
      tenantName: 'Example Franchise',
      tenantType: 'franchise',
    });
    expect(navFor('franchise', me.memberships[0]?.permissions ?? []).map((n) => n.label)).toEqual([
      'Dashboard',
      'Leads and students',
    ]);
  });

  it('TEN-02: keeps the codes of one tenant out of another', () => {
    const me = meFromResponse(
      response([
        { tenantId: HQ, appliesTo: 'tenant', object: null, permissions: ['sis.record.manage'] },
        {
          tenantId: FRANCHISE,
          appliesTo: 'tenant',
          object: null,
          permissions: ['admissions.lead.manage'],
        },
      ]),
    );
    expect(can(me, 'sis.record.manage', HQ)).toBe(true);
    expect(can(me, 'sis.record.manage', FRANCHISE)).toBe(false);
  });

  it('keeps an object-scoped grant with its object, for the API to check', () => {
    const me = meFromResponse(
      response([
        {
          tenantId: HQ,
          appliesTo: 'object',
          object: { type: 'course_offering', id: OFFERING },
          permissions: ['assessment.moderation.resolve'],
        },
      ]),
    );
    expect(me.memberships[0]?.objectScopes).toEqual([{ type: 'course_offering', id: OFFERING }]);
    expect(navFor('staff', me.memberships[0]?.permissions ?? []).map((n) => n.label)).toContain(
      'Reviews to do',
    );
  });

  it('SEC-02: drops codes the web app does not know, so they open nothing', () => {
    const me = meFromResponse(
      response([
        {
          tenantId: HQ,
          appliesTo: 'tenant',
          object: null,
          permissions: ['made.up.code', 'sis.record.read_own'],
        },
      ]),
    );
    expect(me.memberships[0]?.permissions).toEqual(['sis.record.read_own']);
  });

  it('FMS-09: never places a franchise finance approver in the headquarters staff portal', () => {
    const me = meFromResponse(
      response([
        {
          tenantId: FRANCHISE,
          appliesTo: 'tenant',
          object: null,
          permissions: ['finance.ledger.read', 'finance.refund.approve'],
        },
      ]),
    );
    expect(me.memberships[0]?.tenantType).toBeNull();
    expect(membershipsFor('staff', me)).toEqual([]);
    expect(membershipsFor('hq', me)).toEqual([]);
  });

  it('places a tenant of unknown type by the level of its codes', () => {
    const me = meFromResponse(
      response([
        { tenantId: HQ, appliesTo: 'tenant', object: null, permissions: ['sis.record.manage'] },
        {
          tenantId: FRANCHISE,
          appliesTo: 'tenant',
          object: null,
          permissions: ['admissions.lead.manage'],
        },
      ]),
    );
    expect(membershipsFor('staff', me).map((m) => m.tenantId)).toEqual([HQ]);
    expect(membershipsFor('franchise', me).map((m) => m.tenantId)).toEqual([FRANCHISE]);
  });

  it('names and places each tenant from the answer itself (task 37b (a))', () => {
    const me = meFromResponse(
      response([
        {
          tenantId: FRANCHISE,
          tenantName: 'Example North Learning Partners',
          tenantType: 'franchise',
          appliesTo: 'tenant',
          object: null,
          permissions: ['admissions.lead.manage'],
        },
      ]),
    );
    expect(me.memberships[0]).toMatchObject({
      tenantName: 'Example North Learning Partners',
      tenantType: 'franchise',
    });
    expect(membershipsFor('franchise', me).map((m) => m.tenantId)).toEqual([FRANCHISE]);
    expect(membershipsFor('staff', me)).toEqual([]);
  });

  it('SEC-02: refuses a tenant type it does not know, and a name outside the contract', () => {
    expect(
      parseMeResponse(
        response([
          {
            tenantId: HQ,
            tenantType: 'galaxy' as never,
            appliesTo: 'tenant',
            object: null,
            permissions: [],
          },
        ]),
      ),
    ).toBeNull();
    const named = (tenantName: string) =>
      parseMeResponse(
        response([
          { tenantId: HQ, tenantName, appliesTo: 'tenant', object: null, permissions: [] },
        ]),
      );
    expect(named('')).toBeNull();
    expect(named('x'.repeat(201))).toBeNull();
    expect(named('Example HQ')).not.toBeNull();
  });

  it('opens nothing for a person with no grants', () => {
    const me = meFromResponse(response([]));
    expect(me.memberships).toEqual([]);
    expect(homeFor(me)).toBe('/');
    expect(membershipsFor('staff', me)).toEqual([]);
  });

  it('names a tenant it cannot look up plainly, and greets a person with no name', () => {
    const me = meFromResponse({
      ...response([
        { tenantId: HQ, appliesTo: 'tenant', object: null, permissions: ['sis.record.manage'] },
      ]),
      displayName: null,
    });
    expect(me.displayName).toBe('Your account');
    expect(me.memberships[0]).toMatchObject({ tenantName: 'Your organisation', tenantType: null });
  });

  it('refuses an answer that is not the GET /v1/me contract', () => {
    expect(parseMeResponse(response([]))).not.toBeNull();
    expect(parseMeResponse({ personId: 'x' })).toBeNull();
    expect(parseMeResponse(null)).toBeNull();
    expect(
      parseMeResponse({
        ...response([]),
        access: [{ tenantId: HQ, appliesTo: 'everywhere', object: null, permissions: [] }],
      }),
    ).toBeNull();
  });
});

describe('own codes from GET /v1/me (selfPermissions)', () => {
  const STUDENT_CODES = ['sis.record.read_own', 'admissions.application.write_own'];

  it('opens the student portal for a student, whose grants belong to no tenant', () => {
    const me = meFromResponse({
      ...response([]),
      selfPermissions: [...STUDENT_CODES, 'x.unknown'],
    });
    expect(me.memberships).toEqual([]);
    expect(me.selfPermissions).toEqual([...STUDENT_CODES].sort());
    const [own] = membershipsFor('student', me);
    expect(own).toMatchObject({ tenantId: '', tenantType: null });
    expect(navFor('student', own?.permissions ?? []).map((n) => n.href)).toContain('/app/grades');
    expect(homeFor(me)).toBe('/app');
    expect(safeNext('/app/fees', me)).toBe('/app/fees');
  });

  it('lets an applicant apply, and opens no staff, centre or HQ portal with own codes', () => {
    const me = meFromResponse({
      ...response([]),
      selfPermissions: ['admissions.application.write_own'],
    });
    expect(canApply(me)).toBe(true);
    expect(homeFor(me)).toBe('/application-status');
    for (const portal of ['staff', 'franchise', 'hq'] as const) {
      expect(membershipsFor(portal, me)).toEqual([]);
    }
  });

  it('refuses own codes that are not a list of strings', () => {
    expect(parseMeResponse({ ...response([]), selfPermissions: 'sis.record.read_own' })).toBeNull();
    expect(parseMeResponse({ ...response([]), selfPermissions: [1] })).toBeNull();
    expect(parseMeResponse({ ...response([]), selfPermissions: [] })).not.toBeNull();
  });
});

describe('the copy of the GET /v1/me contract', () => {
  // The API owns the contract (packages/contracts). Reading its source as text keeps this copy in
  // step without needing the package's build output.
  const source = readFileSync(
    path.resolve(import.meta.dirname, '../../../../../packages/contracts/src/identity/me.ts'),
    'utf8',
  );

  it('knows the same tenant types as TenantTypeSchema', () => {
    const tenants = readFileSync(
      path.resolve(import.meta.dirname, '../../../../../packages/contracts/src/tenancy/tenants.ts'),
      'utf8',
    );
    const list = /TenantTypeSchema = z\.enum\(\[([^\]]*)\]\)/.exec(tenants)?.[1] ?? '';
    const types = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(types.length).toBeGreaterThan(0);
    expect(types.every((t) => isTenantType(t))).toBe(true);
    expect(['campus', 'galaxy'].some((t) => isTenantType(t))).toBe(false);
  });

  it('has the same fields as MeResponseSchema', () => {
    // A field is `name: z...` or `name: SomeSchema` (task 37b: `tenantType: TenantTypeSchema`).
    const fields = [...source.matchAll(/^\s+([a-zA-Z]+): (?:z\b|[A-Z][A-Za-z]*Schema\b)/gm)]
      .map((m) => m[1])
      .sort();
    expect(fields).toEqual(
      [
        'membershipId',
        'tenantId',
        'kind',
        'validTo',
        'tenantId',
        'tenantName',
        'tenantType',
        'appliesTo',
        'object',
        'type',
        'id',
        'permissions',
        'personId',
        'displayName',
        'memberships',
        'access',
        'selfPermissions',
      ].sort(),
    );
  });

  it('has the same values in each list of choices', () => {
    const lists = [...source.matchAll(/z\.enum\(\[([^\]]*)\]\)/g)].map((m) => m[1]);
    expect(lists).toEqual([
      "'staff', 'contractor', 'owner'",
      "'tenant', 'subtree', 'object'",
      "'course_offering', 'section', 'assessment_delivery', 'exam_sitting'",
    ]);
    expect(source).toContain('displayName: z.string().max(200).nullable()');
  });

  it('refuses a name longer than the contract allows', () => {
    expect(parseMeResponse({ ...response([]), displayName: 'x'.repeat(201) })).toBeNull();
  });
});
