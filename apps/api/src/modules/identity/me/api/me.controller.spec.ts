import 'reflect-metadata';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { InMemoryIdentityStore } from '../../../../platform/auth/testing/in-memory-identity-store.js';
import { LocalKeyStore } from '../../../../platform/key-store/testing/local-key-store.js';
import type { DatabaseClients, Registrant } from '../../../../platform/index.js';
import { selfRolesOf } from '../application/self-roles.js';
import { MeController } from './me.controller.js';

// GET /v1/me as the first sign-in (Milestone 1 task 37b (f)) and the
// self-scope rule of task 37b (c). The database paths run in
// self-service-slice.int.spec.ts; these cases never reach the database.

const REGISTRANT: Registrant = {
  issuer: 'http://localhost:8180/realms/ivu',
  subject: '00000000-0000-4000-8000-00000000c037',
  sessionId: 'fake-session-first',
  clientId: 'ivu-applicant',
  email: 'first.applicant@example.com',
  emailVerified: true,
  existingPersonId: undefined,
  givenName: 'Example',
  familyName: 'Applicant',
};

/** Database clients whose every use fails the test: the route must refuse first. */
function unreachableDatabase(): DatabaseClients {
  const refuse = new Proxy(
    {},
    {
      get: () => {
        throw new Error('the database must not be reached');
      },
    },
  );
  return { writer: refuse, reader: refuse } as unknown as DatabaseClients;
}

function controller(
  registrationEnabled: boolean,
  identities: InMemoryIdentityStore = new InMemoryIdentityStore(),
): MeController {
  return new MeController(
    unreachableDatabase(),
    new LocalKeyStore({ nodeEnv: 'test' }),
    identities,
    registrationEnabled,
    ['ivu-applicant'],
    async () => false,
  );
}

describe('GET /v1/me first sign-in (task 37b (f))', () => {
  it('creates nothing while registration is closed: 403 identity.registration_closed', async () => {
    const refused = controller(false).me(undefined, undefined, REGISTRANT);

    await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
    await expect(refused).rejects.toMatchObject({
      response: { code: 'identity.registration_closed' },
    });
  });

  it.each([
    ['no name claims', { givenName: undefined, familyName: undefined }],
    ['a blank family name', { familyName: '' }],
    ['a name longer than 100 characters', { givenName: 'x'.repeat(101) }],
    ['an invisible format character', { givenName: 'Exa\u202Emple' }],
  ])(
    'answers 403 identity.registration_required for %s, before any database work',
    async (_label, names) => {
      const refused = controller(true).me(undefined, undefined, { ...REGISTRANT, ...names });

      await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refused).rejects.toMatchObject({
        response: { code: 'identity.registration_required' },
      });
    },
  );
});

describe('GET /v1/me first sign-in after a logout (security review of task 37b)', () => {
  it('answers 401 and creates nothing when the session ended after the guard checked it', async () => {
    const identities = new InMemoryIdentityStore().revokeSession(
      REGISTRANT.issuer,
      REGISTRANT.sessionId,
    );

    const headers = new Map<string, string>();
    const reply = { header: (name: string, value: string) => headers.set(name, value) };

    const refused = controller(true, identities).me(undefined, undefined, REGISTRANT, reply);

    await expect(refused).rejects.toBeInstanceOf(UnauthorizedException);
    // The same RFC 6750 challenge as every sign-in guard 401.
    expect(headers.get('WWW-Authenticate')).toBe('Bearer realm="ivu", error="invalid_token"');
  });
});

describe('self-scope roles of GET /v1/me (task 37b (c), data model 4.4)', () => {
  it('gives the applicant role to an applicant-client sign-in only', () => {
    expect(
      selfRolesOf({ clientId: 'ivu-applicant', applicantClientIds: ['ivu-applicant'] }),
    ).toEqual(['applicant']);
    expect(selfRolesOf({ clientId: 'ivu-staff', applicantClientIds: ['ivu-applicant'] })).toEqual(
      [],
    );
    expect(selfRolesOf({ clientId: 'ivu-applicant', applicantClientIds: [] })).toEqual([]);
  });

  it('gives the student role to a person with a student record, whatever the client (task 28)', () => {
    expect(
      selfRolesOf({
        clientId: 'ivu-staff',
        applicantClientIds: ['ivu-applicant'],
        isStudent: true,
      }),
    ).toEqual(['student']);
    expect(
      selfRolesOf({
        clientId: 'ivu-applicant',
        applicantClientIds: ['ivu-applicant'],
        isStudent: true,
      }),
    ).toEqual(['applicant', 'student']);
    expect(
      selfRolesOf({ clientId: 'ivu-staff', applicantClientIds: [], isStudent: false }),
    ).toEqual([]);
  });
});
