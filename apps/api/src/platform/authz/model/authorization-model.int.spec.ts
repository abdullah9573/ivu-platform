import { readFileSync } from 'node:fs';
import { CredentialsMethod, OpenFgaClient } from '@openfga/sdk';
import {
  OpenFgaChecker,
  OpenFgaTupleStore,
  UnreviewedModelError,
  type OpenFgaSettings,
} from '../openfga/openfga-clients.js';
import {
  OPENFGA_IMAGE,
  TEST_LIST_OBJECTS_MAX_RESULTS,
  createTestStore,
  startOpenFga,
  type StartedOpenFga,
} from '../testing/openfga-container.js';
import { tuplesForEdges, tuplesForGrant, type FgaTuple, type GrantFact } from '../tuples/tuples.js';
import { AUTHORIZATION_MODEL } from './authorization-model.js';

// Model tests against a real OpenFGA (threat model FGA-2, FGA-4, FGA-6;
// SEC-02, FMS-09, TEN-05; Milestone 0 task 13). The tuples come from the
// same generator the sync uses, so these tests cover generator and model
// together: horizontal and vertical escalation, object scopes, time-bound
// grants, break-glass limits and request-context forgery.

const NOW = new Date('2026-12-19T12:00:00Z');

const id = (n: number): string => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const HQ = id(0x100);
const REGION = id(0x101);
const FRANCHISE_A = id(0x102);
const CENTRE_A = id(0x103);
const FRANCHISE_B = id(0x104);
const OFFERING_X = id(0x200);
const OFFERING_Y = id(0x201);
const PERSON = id(0xa1);

const MANAGE = 'core.membership.manage';

function fact(overrides: Partial<GrantFact> & Pick<GrantFact, 'grantId'>): GrantFact {
  return {
    personId: PERSON,
    tenantId: FRANCHISE_A,
    kind: 'standard',
    inheritsDown: true,
    scopeObjectType: null,
    scopeObjectId: null,
    validFrom: new Date('2026-12-01T00:00:00Z'),
    validUntil: null,
    permissions: [MANAGE],
    ...overrides,
  };
}

function grantTuples(grant: GrantFact): FgaTuple[] {
  const result = tuplesForGrant(grant);
  if ('skipped' in result) throw new Error(result.skipped);
  return [...result.tuples];
}

describe('OpenFGA model against a real server (FGA-2)', () => {
  let fga: StartedOpenFga;
  let settings: { api: OpenFgaSettings; sync: OpenFgaSettings };
  let checker: OpenFgaChecker;
  let store: OpenFgaTupleStore;

  beforeAll(async () => {
    fga = await startOpenFga();
    settings = await createTestStore(fga);
    checker = new OpenFgaChecker(settings.api, TEST_LIST_OBJECTS_MAX_RESULTS);
    store = new OpenFgaTupleStore(settings.sync);
    await store.apply({
      writes: tuplesForEdges([
        { parentId: HQ, childId: REGION },
        { parentId: REGION, childId: FRANCHISE_A },
        { parentId: FRANCHISE_A, childId: CENTRE_A },
        { parentId: REGION, childId: FRANCHISE_B },
      ]),
      deletes: [],
    });
  }, 180_000);

  afterAll(async () => {
    await fga?.container.stop();
  });

  async function allowed(
    grantId: string,
    object: string,
    options: { permission?: string; now?: Date; live?: string[] } = {},
  ): Promise<boolean> {
    const [type, objectId] = object.split(':') as ['tenant', string];
    return checker.check({
      personId: PERSON,
      permission: options.permission ?? MANAGE,
      object: { type, id: objectId },
      liveGrantIds: options.live ?? [grantId],
      now: options.now ?? NOW,
    });
  }

  it('uses the same pinned image as the local stack', () => {
    const compose = readFileSync(
      new URL('../../../../../../docker/openfga/compose.yaml', import.meta.url),
      'utf8',
    );
    expect(compose).toContain(`image: ${OPENFGA_IMAGE}`);
  });

  it('accepts the deployed model as the reviewed one, and refuses any other (FGA-2)', async () => {
    await expect(checker.verifyPinnedModel()).resolves.toBeUndefined();

    const admin = new OpenFgaClient({
      apiUrl: fga.apiUrl,
      storeId: settings.api.storeId,
      credentials: { method: CredentialsMethod.ApiToken, config: { token: fga.keys.deploy } },
    });
    const widened = structuredClone(AUTHORIZATION_MODEL);
    const tenant = widened.type_definitions.find((type) => type.type === 'tenant')!;
    // An unreviewed change: grants that do not inherit (acts_here) now
    // reach every tenant below too.
    tenant.relations!['acts'] = {
      union: {
        child: [
          { computedUserset: { relation: 'acts_here' } },
          { computedUserset: { relation: 'acts_down' } },
          {
            tupleToUserset: {
              tupleset: { relation: 'parent' },
              computedUserset: { relation: 'acts' },
            },
          },
        ],
      },
    };
    const { authorization_model_id: unreviewed } = await admin.writeAuthorizationModel(widened);
    const pinnedToUnreviewed = new OpenFgaChecker(
      { ...settings.api, authorizationModelId: unreviewed },
      10,
    );

    await expect(pinnedToUnreviewed.verifyPinnedModel()).rejects.toBeInstanceOf(
      UnreviewedModelError,
    );
  });

  describe('tenant hierarchy and roles', () => {
    const INHERITING = id(0xc1);
    const LOCAL = id(0xc2);
    const REGISTRAR = id(0xc3);

    beforeAll(async () => {
      await store.apply({
        writes: [
          ...grantTuples(fact({ grantId: INHERITING })),
          ...grantTuples(
            fact({ grantId: LOCAL, inheritsDown: false, permissions: ['admissions.lead.manage'] }),
          ),
          ...grantTuples(
            fact({ grantId: REGISTRAR, tenantId: HQ, permissions: ['sis.record.manage'] }),
          ),
        ],
        deletes: [],
      });
    });

    it('lets an inheriting role act on its tenant and the tenants below it', async () => {
      expect(await allowed(INHERITING, `tenant:${FRANCHISE_A}`)).toBe(true);
      expect(await allowed(INHERITING, `tenant:${CENTRE_A}`)).toBe(true);
    });

    it('denies a sibling franchise (horizontal escalation, TOP-1)', async () => {
      expect(await allowed(INHERITING, `tenant:${FRANCHISE_B}`)).toBe(false);
    });

    it('denies the parent region and HQ (vertical escalation up the tree)', async () => {
      expect(await allowed(INHERITING, `tenant:${REGION}`)).toBe(false);
      expect(await allowed(INHERITING, `tenant:${HQ}`)).toBe(false);
    });

    it('denies a permission the role does not have (vertical escalation within a tenant)', async () => {
      expect(
        await allowed(INHERITING, `tenant:${FRANCHISE_A}`, { permission: 'sis.record.manage' }),
      ).toBe(false);
    });

    it('keeps a role that does not inherit on its own tenant', async () => {
      const lead = { permission: 'admissions.lead.manage' };
      expect(await allowed(LOCAL, `tenant:${FRANCHISE_A}`, lead)).toBe(true);
      expect(await allowed(LOCAL, `tenant:${CENTRE_A}`, lead)).toBe(false);
    });

    it('lets an HQ role that inherits act everywhere below HQ', async () => {
      const records = { permission: 'sis.record.manage' };
      expect(await allowed(REGISTRAR, `tenant:${FRANCHISE_B}`, records)).toBe(true);
      expect(await allowed(REGISTRAR, `tenant:${CENTRE_A}`, records)).toBe(true);
    });

    it('ignores condition values a caller tries to add to the query (FGA-4)', async () => {
      const raw = new OpenFgaClient({
        apiUrl: fga.apiUrl,
        storeId: settings.api.storeId,
        authorizationModelId: settings.api.authorizationModelId,
        credentials: { method: CredentialsMethod.ApiToken, config: { token: fga.keys.api } },
      });
      const forged = await raw.check({
        user: `person:${PERSON}`,
        relation: 'acts',
        object: `tenant:${FRANCHISE_A}`,
        context: {
          current_time: NOW.toISOString(),
          permission: 'sis.record.manage',
          live_grant_ids: [INHERITING],
          // Persisted tuple values win over request values.
          role_permissions: ['sis.record.manage'],
          valid_until: '9999-12-31T00:00:00Z',
        },
      });
      expect(forged.allowed).toBe(false);
    });

    it('lists the tenants a person may act on, within the result cap (FGA-6)', async () => {
      const list = await checker.listObjects({
        personId: PERSON,
        permission: MANAGE,
        type: 'tenant',
        liveGrantIds: [INHERITING],
        now: NOW,
      });
      expect(list).toEqual({ ids: [FRANCHISE_A, CENTRE_A].sort(), truncated: false });
    });
  });

  describe('time-bound grants and revocation (FMS-09, TEN-04)', () => {
    const DELEGATION = id(0xd1);

    beforeAll(async () => {
      await store.apply({
        writes: grantTuples(
          fact({
            grantId: DELEGATION,
            kind: 'delegation',
            tenantId: FRANCHISE_B,
            validFrom: new Date('2026-12-19T00:00:00Z'),
            validUntil: new Date('2026-12-20T00:00:00Z'),
          }),
        ),
        deletes: [],
      });
    });

    it('allows a delegation only inside its window', async () => {
      const tenant = `tenant:${FRANCHISE_B}`;
      expect(await allowed(DELEGATION, tenant)).toBe(true);
      expect(await allowed(DELEGATION, tenant, { now: new Date('2026-12-18T23:59:59Z') })).toBe(
        false,
      );
      expect(await allowed(DELEGATION, tenant, { now: new Date('2026-12-20T00:00:00Z') })).toBe(
        false,
      );
    });

    it('denies a grant that is no longer in the caller’s live grants, before its tuple is gone', async () => {
      expect(await allowed(DELEGATION, `tenant:${FRANCHISE_B}`, { live: [] })).toBe(false);
    });
  });

  describe('break-glass (TEN-05)', () => {
    const BREAK_GLASS = id(0xe1);
    const TOO_LONG = id(0xe2);

    beforeAll(async () => {
      await store.apply({
        writes: [
          ...grantTuples(
            fact({
              grantId: BREAK_GLASS,
              kind: 'break_glass',
              tenantId: FRANCHISE_A,
              validFrom: new Date('2026-12-19T11:00:00Z'),
              validUntil: new Date('2026-12-19T13:00:00Z'),
            }),
          ),
          ...grantTuples(
            fact({
              grantId: TOO_LONG,
              kind: 'break_glass',
              tenantId: FRANCHISE_B,
              validFrom: new Date('2026-12-18T00:00:00Z'),
              validUntil: new Date('2026-12-21T00:00:00Z'),
            }),
          ),
        ],
        deletes: [],
      });
    });

    it('covers only its own tenant, even on a role that inherits down', async () => {
      expect(await allowed(BREAK_GLASS, `tenant:${FRANCHISE_A}`)).toBe(true);
      expect(await allowed(BREAK_GLASS, `tenant:${CENTRE_A}`)).toBe(false);
    });

    it('never works for a window longer than 24 hours', async () => {
      expect(await allowed(TOO_LONG, `tenant:${FRANCHISE_B}`)).toBe(false);
    });

    it('refuses a tuple that would let a break-glass grant inherit down', async () => {
      await expect(
        store.apply({
          writes: [
            {
              user: `break_glass_grant:${BREAK_GLASS}#holder`,
              relation: 'acts_down',
              object: `tenant:${FRANCHISE_A}`,
              condition: { name: 'role_permits', context: { role_permissions: [MANAGE] } },
            },
          ],
          deletes: [],
        }),
      ).rejects.toThrow();
    });
  });

  describe('object scopes (D16)', () => {
    const EXAMINER = id(0xf1);

    beforeAll(async () => {
      await store.apply({
        writes: grantTuples(
          fact({
            grantId: EXAMINER,
            tenantId: HQ,
            inheritsDown: false,
            scopeObjectType: 'course_offering',
            scopeObjectId: OFFERING_X,
            permissions: ['assessment.moderation.resolve'],
          }),
        ),
        deletes: [],
      });
    });

    it('allows the scoped object only, never the whole tenant', async () => {
      const moderate = { permission: 'assessment.moderation.resolve' };
      expect(await allowed(EXAMINER, `course_offering:${OFFERING_X}`, moderate)).toBe(true);
      expect(await allowed(EXAMINER, `course_offering:${OFFERING_Y}`, moderate)).toBe(false);
      expect(await allowed(EXAMINER, `tenant:${HQ}`, moderate)).toBe(false);
    });
  });

  it('fails closed when OpenFGA is unreachable (FGA-6)', async () => {
    const offline = new OpenFgaChecker(
      { ...settings.api, apiUrl: 'http://127.0.0.1:9', timeoutMs: 200 },
      10,
    );
    await expect(
      offline.check({
        personId: PERSON,
        permission: MANAGE,
        object: { type: 'tenant', id: FRANCHISE_A },
        liveGrantIds: [],
        now: NOW,
      }),
    ).rejects.toThrow('OpenFGA check failed');
  });
});
