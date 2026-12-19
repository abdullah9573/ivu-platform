import { randomBytes } from 'node:crypto';
import type { PersonPrincipal } from '../../auth/principal.js';
import { principalCacheKey } from '../../cache/cache-keys.js';
import { MemoryCacheStore } from '../../cache/testing/memory-cache-store.js';
import type { CallerAccess } from '../caller-access.js';
import {
  AuthContextCache,
  MAX_CONTEXT_TTL_MS,
  type ContextRejection,
} from './auth-context-cache.js';

const PERSON = '01900000-0000-7000-8000-0000000000a1';
const OTHER = '01900000-0000-7000-8000-0000000000a2';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const FOREIGN_TENANT = '01900000-0000-7000-8000-0000000000b9';
const GRANT = '01900000-0000-7000-8000-0000000000c1';

function principal(personId = PERSON, sessionId = 'example-session-1'): PersonPrincipal {
  return {
    kind: 'person',
    accountId: '01900000-0000-7000-8000-0000000000e1',
    personId,
    issuer: 'http://localhost:8180/realms/ivu',
    subject: 'example-subject',
    sessionId,
    clientId: 'ivu-staff',
    authenticationLevel: 'mfa',
    authenticatedAt: undefined,
  };
}

function access(validUntil: Date | null, personId = PERSON): CallerAccess {
  return {
    personId,
    memberships: [{ tenantId: TENANT, membershipId: GRANT, kind: 'staff', validTo: null }],
    grants: [
      {
        id: GRANT,
        tenantId: TENANT,
        scopeObjectId: null,
        kind: 'standard',
        status: 'approved',
        revokedAt: null,
        validFrom: new Date('2026-12-01T00:00:00Z'),
        validTo: validUntil,
        role: {
          code: 'franchise_admin',
          inheritsDown: true,
          allowsGlobalScope: false,
          permissions: ['core.membership.manage'],
        },
      },
    ],
    tenantIds: [TENANT],
    validUntil,
  };
}

function setup(loaded: () => CallerAccess) {
  let now = new Date('2026-12-19T10:00:00Z');
  const clock = () => now;
  const cache = new MemoryCacheStore(clock);
  const loads: string[] = [];
  const rejections: ContextRejection[] = [];
  const contexts = new AuthContextCache({
    cache,
    load: (personId) => {
      loads.push(personId);
      return Promise.resolve(loaded());
    },
    signingKey: randomBytes(32),
    now: clock,
    onRejected: (reason) => rejections.push(reason),
  });
  return {
    cache,
    contexts,
    loads,
    rejections,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe('signed auth-context cache (VK-1, D16)', () => {
  it('serves a verified entry from the cache within its lifetime', async () => {
    const { contexts, loads } = setup(() => access(null));

    const first = await contexts.load(principal());
    const second = await contexts.load(principal());

    expect(loads).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second.grants[0]!.validFrom).toBeInstanceOf(Date);
  });

  it('forgets only the given session, so its next request loads from the database (task 14)', async () => {
    const { contexts, loads } = setup(() => access(null));
    await contexts.load(principal());
    await contexts.load(principal(PERSON, 'example-session-2'));

    await contexts.forget(principal());
    await contexts.load(principal());
    await contexts.load(principal(PERSON, 'example-session-2'));

    expect(loads).toHaveLength(3);
  });

  it('reloads from the database after 60 seconds at most (TEN-04, FGA-3)', async () => {
    const { contexts, loads, advance } = setup(() => access(null));

    await contexts.load(principal());
    advance(MAX_CONTEXT_TTL_MS);
    await contexts.load(principal());

    expect(loads).toHaveLength(2);
  });

  it('expires at the earliest valid_to when that comes before 60 seconds', async () => {
    const { contexts, loads, advance } = setup(() => access(new Date('2026-12-19T10:00:20Z')));

    await contexts.load(principal());
    advance(19_999);
    await contexts.load(principal());
    advance(1);
    await contexts.load(principal());

    expect(loads).toHaveLength(2);
  });

  it('rejects a tampered entry and reloads it from the database (TOP-2)', async () => {
    const { cache, contexts, loads, rejections } = setup(() => access(null));
    await contexts.load(principal());
    const key = principalCacheKey(principal(), 'authz-context-v2');
    const [signature, body] = cache.peek(key)!.split('.');
    const forged = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'));
    forged.access.tenantIds.push(FOREIGN_TENANT);
    cache.poke(key, `${signature}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}`);

    const result = await contexts.load(principal());

    expect(rejections).toEqual(['bad_signature']);
    expect(loads).toHaveLength(2);
    expect(result.tenantIds).toEqual([TENANT]);
  });

  it('rejects a validly signed entry of an older payload shape (review R2-N2)', async () => {
    const { cache, contexts, rejections } = setup(() => access(null));
    const key = principalCacheKey(principal(), 'authz-context-v2');
    const current = contexts.sign(principal(), access(null), Date.parse('2026-12-19T10:00:30Z'));
    const body = JSON.parse(Buffer.from(current.split('.')[1]!, 'base64url').toString('utf8'));
    delete body.access.grants[0].role.permissions;
    // Re-signed with the real key, as a buggy writer would: still refused.
    const resigned = (contexts as unknown as { mac(body: string): string }).mac(
      JSON.stringify(body),
    );
    cache.poke(key, `${resigned}.${Buffer.from(JSON.stringify(body)).toString('base64url')}`);

    await contexts.load(principal());

    expect(rejections).toEqual(['malformed']);
  });

  it('rejects an entry signed with another key', async () => {
    const { cache, contexts, rejections } = setup(() => access(null));
    const attacker = new AuthContextCache({
      cache,
      load: () => Promise.resolve(access(null)),
      signingKey: randomBytes(32),
      now: () => new Date('2026-12-19T10:00:00Z'),
    });
    const key = principalCacheKey(principal(), 'authz-context-v2');
    await cache.set(key, attacker.sign(principal(), access(null), Date.parse('2027-01-01')), 1_000);

    await contexts.load(principal());

    expect(rejections).toEqual(['bad_signature']);
  });

  it("refuses another person's valid entry copied under this session's key", async () => {
    const { cache, contexts, rejections } = setup(() => access(null));
    const key = principalCacheKey(principal(), 'authz-context-v2');
    const othersEntry = contexts.sign(
      principal(OTHER),
      access(null, OTHER),
      Date.parse('2026-12-19T10:00:30Z'),
    );
    cache.poke(key, othersEntry);

    await contexts.load(principal());

    expect(rejections).toEqual(['wrong_principal']);
  });

  it('keeps one entry per session, so sessions never share a context', () => {
    expect(principalCacheKey(principal(PERSON, 'a'), 'authz-context-v2')).not.toBe(
      principalCacheKey(principal(PERSON, 'b'), 'authz-context-v2'),
    );
    expect(principalCacheKey(principal(), 'authz-context-v2')).toMatch(
      /^ivu:api:authz-context-v2:person:[0-9a-f-]{36}:session:[A-Za-z0-9_-]+$/,
    );
  });

  it('loads from the database when the cache fails, and refuses a short key', async () => {
    const contexts = new AuthContextCache({
      cache: {
        get: () => Promise.reject(new Error('cache down')),
        set: () => Promise.reject(new Error('cache down')),
        delete: () => Promise.resolve(),
      },
      load: () => Promise.resolve(access(null)),
      signingKey: randomBytes(32),
    });
    await expect(contexts.load(principal())).resolves.toMatchObject({ tenantIds: [TENANT] });
    expect(
      () =>
        new AuthContextCache({
          cache: new MemoryCacheStore(),
          load: () => Promise.resolve(access(null)),
          signingKey: randomBytes(16),
        }),
    ).toThrow('at least 32 bytes');
  });
});
