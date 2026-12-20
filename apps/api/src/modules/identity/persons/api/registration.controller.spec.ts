import 'reflect-metadata';
import { ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { InMemoryIdentityStore } from '../../../../platform/auth/testing/in-memory-identity-store.js';
import { LocalKeyStore } from '../../../../platform/key-store/testing/local-key-store.js';
import type { DatabaseClients, Registrant } from '../../../../platform/index.js';
import { RegistrationController } from './registration.controller.js';

// Public self-registration stays closed until the edge CAPTCHA and the
// registration rate limit are live (owner decision 2026-12-18; Milestone 1
// tasks 2 and 12). The database is never reached while it is closed.

const REGISTRANT: Registrant = {
  issuer: 'http://localhost:8180/realms/ivu',
  subject: '00000000-0000-4000-8000-00000000c001',
  sessionId: 'fake-session-closed',
  clientId: 'ivu-applicant',
  email: 'closed.applicant@example.com',
  emailVerified: true,
  existingPersonId: undefined,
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

describe('POST /v1/registrations while registration is closed (task 12 before public use)', () => {
  it('refuses with 403 identity.registration_closed and touches nothing', async () => {
    const database = unreachableDatabase();
    const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
    const controller = new RegistrationController(
      database,
      keyStore,
      new InMemoryIdentityStore(),
      false,
    );

    const refused = controller.register(
      { givenName: 'Example', familyName: 'Applicant' },
      REGISTRANT,
    );

    await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
    await expect(refused).rejects.toMatchObject({
      response: { code: 'identity.registration_closed' },
    });
  });
});

describe('POST /v1/registrations with a token email that is not canonical (security review S1)', () => {
  it.each([
    ['a decomposed character (not NFC)', 'cafe\u0301.applicant@example.com'],
    ['upper case', 'Upper.Applicant@example.com'],
    ['surrounding spaces', ' spaced.applicant@example.com'],
    ['no address at all', 'not-an-address'],
  ])(
    'refuses %s with 422 identity.email_invalid before any database work',
    async (_label, email) => {
      const database = unreachableDatabase();
      const controller = new RegistrationController(
        database,
        new LocalKeyStore({ nodeEnv: 'test' }),
        new InMemoryIdentityStore(),
        true,
      );

      const refused = controller.register(
        { givenName: 'Example', familyName: 'Applicant' },
        { ...REGISTRANT, email },
      );

      await expect(refused).rejects.toBeInstanceOf(UnprocessableEntityException);
      await expect(refused).rejects.toMatchObject({ response: { code: 'identity.email_invalid' } });
    },
  );
});
