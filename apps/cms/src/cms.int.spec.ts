import { createRequire } from 'node:module';
import { getPayload, type Payload } from 'payload';
import { inject } from 'vitest';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, signSession } from './auth/session';

// The CMS against a real database (Milestone 1 task 33 "Done when"; SRS
// CMS-AWARD-04): an unauthorized publication is refused and a rollback
// restores the earlier version; a Payload local-login attempt is refused;
// an offboarded staff member (no session, no CMS code) cannot reach the
// admin; an anonymous request for a draft or an old version is refused.
// Also the start-up check of the owner decision of 2026-12-25 (Payload with
// pino 9.13.0). Every value is fake.

const SECRET = 'test-only-session-secret-000000000000000';

function text(value: string) {
  return {
    root: {
      type: 'root',
      format: '',
      indent: 0,
      version: 1,
      direction: 'ltr',
      children: [
        {
          type: 'paragraph',
          format: '',
          indent: 0,
          version: 1,
          direction: 'ltr',
          textFormat: 0,
          children: [
            {
              type: 'text',
              text: value,
              format: 0,
              mode: 'normal',
              style: '',
              detail: 0,
              version: 1,
            },
          ],
        },
      ],
    },
  };
}

describe('the website CMS (M1-33, CMS-AWARD-04)', () => {
  let payload: Payload;
  let editor: Record<string, unknown> & { id: number | string };
  let publisher: Record<string, unknown> & { id: number | string };

  beforeAll(async () => {
    Object.assign(process.env, {
      CMS_DATABASE_URL: inject('cmsDatabaseUrl'),
      CMS_PAYLOAD_SECRET: 'test-only-payload-secret-000000000000000',
      CMS_SESSION_SECRET: SECRET,
      CMS_SERVER_URL: 'http://localhost:3200',
      CMS_KEYCLOAK_ISSUER: 'http://localhost:8180/realms/ivu',
      CMS_KEYCLOAK_CLIENT_ID: 'ivu-staff',
      CMS_API_BASE_URL: 'http://localhost:3000',
    });
    const config = (await import('./payload.config.js')).default;
    payload = await getPayload({ config });
    await payload.db.migrate();
    const user = (personId: string, permissions: string[]) =>
      payload.create({
        collection: 'users',
        data: { personId, permissions },
        overrideAccess: true,
      }) as Promise<Record<string, unknown> & { id: number | string }>;
    editor = await user('019b2a00-0000-7000-8000-0000000003e1', ['cms.content.edit']);
    publisher = await user('019b2a00-0000-7000-8000-0000000003e2', ['cms.content.publish']);
  });

  afterAll(async () => {
    await payload?.destroy();
  });

  it('starts Payload with the pino of the owner decision (2026-12-25)', () => {
    const fromPayload = createRequire(createRequire(import.meta.url).resolve('payload'));
    expect((fromPayload('pino/package.json') as { version: string }).version).toBe('9.13.0');
    expect(payload.collections.pages).toBeDefined();
  });

  it('lets an editor save drafts but refuses their publication; a publisher publishes', async () => {
    const data = {
      title: 'Example admissions page',
      slug: 'example-admissions',
      body: text('Draft.'),
    };
    await expect(
      payload.create({
        collection: 'pages',
        data: { ...data, _status: 'published' },
        user: editor,
        overrideAccess: false,
      }),
    ).rejects.toThrow();
    const draft = await payload.create({
      collection: 'pages',
      data,
      draft: true,
      user: editor,
      overrideAccess: false,
    });
    await expect(
      payload.update({
        collection: 'pages',
        id: draft.id,
        data: { _status: 'published' },
        user: editor,
        overrideAccess: false,
      }),
    ).rejects.toThrow();
    const published = await payload.update({
      collection: 'pages',
      id: draft.id,
      data: { _status: 'published' },
      user: publisher,
      overrideAccess: false,
    });
    expect(published._status).toBe('published');
  });

  it('restores an earlier version on rollback, by a publisher only', async () => {
    const first = await payload.create({
      collection: 'policies',
      data: {
        title: 'Example refund policy v1',
        slug: 'example-refund-policy',
        effectiveFrom: '2027-01-01',
        body: text('First text.'),
        _status: 'published',
      },
      user: publisher,
      overrideAccess: false,
    });
    await payload.update({
      collection: 'policies',
      id: first.id,
      data: { title: 'Example refund policy v2', _status: 'published' },
      user: publisher,
      overrideAccess: false,
    });
    const versions = await payload.findVersions({
      collection: 'policies',
      where: {
        parent: { equals: first.id },
        'version.title': { equals: 'Example refund policy v1' },
      },
      user: publisher,
      overrideAccess: false,
    });
    const earlier = versions.docs[0]!;
    await expect(
      payload.restoreVersion({
        collection: 'policies',
        id: String(earlier.id),
        user: editor,
        overrideAccess: false,
      }),
    ).rejects.toThrow();
    await payload.restoreVersion({
      collection: 'policies',
      id: String(earlier.id),
      user: publisher,
      overrideAccess: false,
    });
    const current = await payload.findByID({ collection: 'policies', id: first.id, depth: 0 });
    expect(current.title).toBe('Example refund policy v1');
  });

  it('never shows a draft or an old version to an anonymous reader', async () => {
    const hidden = await payload.create({
      collection: 'news',
      data: {
        title: 'Example unpublished news',
        slug: 'example-unpublished-news',
        publishedOn: '2027-01-02',
        body: text('Not yet.'),
      },
      draft: true,
      user: editor,
      overrideAccess: false,
    });
    const anonymous = await payload.find({
      collection: 'news',
      draft: true,
      overrideAccess: false,
      where: { id: { equals: hidden.id } },
    });
    expect(anonymous.docs).toHaveLength(0);
    await expect(
      payload.findVersions({ collection: 'policies', overrideAccess: false }),
    ).rejects.toThrow();
    await expect(
      payload.findVersions({ collection: 'news', overrideAccess: false }),
    ).rejects.toThrow();
  });

  it('refuses a Payload local login: only the Keycloak session signs in', async () => {
    await expect(
      payload.login({
        collection: 'users',
        data: { email: 'someone@example.com', password: 'example-password' },
      }),
    ).rejects.toThrow();
  });

  it('gives no admin to a person without a session or a CMS code (offboarded staff)', async () => {
    const authOf = async (cookie: string | null) => {
      const headers = new Headers(cookie === null ? {} : { cookie });
      return (await payload.auth({ headers })).user;
    };
    expect(await authOf(null)).toBeNull();
    const personId = String(publisher.personId);
    const valid = await signSession({ personId, permissions: ['cms.content.publish'] }, SECRET);
    expect(await authOf(`${SESSION_COOKIE}=${valid}`)).toMatchObject({ personId });
    // The grants ended: the next sign-in carries no CMS code.
    const none = await signSession({ personId, permissions: [] }, SECRET);
    expect(await authOf(`${SESSION_COOKIE}=${none}`)).toBeNull();
    // A session past its ten minutes (the Keycloak account was disabled meanwhile).
    const old = await signSession(
      { personId, permissions: ['cms.content.publish'] },
      SECRET,
      new Date(Date.now() - (SESSION_TTL_SECONDS + 5) * 1000),
    );
    expect(await authOf(`${SESSION_COOKIE}=${old}`)).toBeNull();
  });
});
