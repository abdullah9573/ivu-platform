import { FakeKeycloak, type PendingSignIn } from '../testing/fake-keycloak.js';
import type { GrantJobTarget, IdentityJobStore } from './identity-job-store.js';
import { LoginPolicySyncJob, MfaEnrolmentJob, MfaEnrolmentRaceError } from './mfa-enrolment-job.js';

// The MFA enrolment job (decision log 2026-12-17 "Task 12 rule"; owner
// decisions 2026-12-18; threat model IDN-1, IDN-4; reviews D2, N4, plugin
// finding 1). Order: login-policy roles, end sessions, delete self-enrolled
// factors, end sessions again, send the admin link. A sign-in that races
// with the job can never leave a factor or a session behind. The realm
// rules are modelled by FakeKeycloak.

const ISSUER = 'http://localhost:8180/realms/ivu';
const SUBJECT = '00000000-0000-4000-8000-00000000c001';
const GRANT = {
  tenantId: '01900000-0000-7000-8000-0000000000c3',
  grantId: '01900000-0000-7000-8000-0000000000c4',
};

function fakeStore(
  level: GrantJobTarget['requiredLevel'],
  options: { status?: string; current?: boolean; issuer?: string; raised?: boolean } = {},
): IdentityJobStore & { revoked: number } {
  const store = {
    revoked: 0,
    grantTarget: () =>
      Promise.resolve({
        personId: '01900000-0000-7000-8000-0000000000c1',
        grantCurrent: options.current ?? true,
        requiredLevel: level,
        identities: [
          {
            issuer: options.issuer ?? ISSUER,
            subject: SUBJECT,
            status: options.status ?? 'active',
          },
        ],
      }),
    grantNeedsEnrolment: () => Promise.resolve(options.raised ?? true),
    revokeGranteeTokens: () => {
      store.revoked += 1;
      return Promise.resolve();
    },
  };
  return store as unknown as IdentityJobStore & { revoked: number };
}

describe('MFA enrolment job (decision log 2026-12-17, IDN-1, IDN-4)', () => {
  it('adds the role, ends sessions, deletes self-enrolled factors, ends sessions again, then sends the link', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    // As an applicant the person added a one-time code themselves (owner
    // decision 2026-12-18), and has a password session.
    const session = keycloak.startPasswordSignIn(SUBJECT).complete();
    expect(keycloak.selfEnrol(SUBJECT, session)).toBe(true);
    const store = fakeStore('mfa');

    const result = await new MfaEnrolmentJob(store, keycloak, ISSUER).run(GRANT);

    expect(result).toEqual({ outcome: 'enrolment_sent', level: 'mfa', accounts: 1 });
    expect(keycloak.calls).toEqual([
      `addLoginPolicyRole ${SUBJECT} ivu-mfa-required`,
      `endAllSessions ${SUBJECT}`,
      `listSecondFactors ${SUBJECT}`,
      `deleteCredential ${SUBJECT}`,
      `endAllSessions ${SUBJECT}`,
      `listSecondFactors ${SUBJECT}`,
      `sendEnrolmentLink ${SUBJECT} CONFIGURE_TOTP 3600`,
    ]);
    expect(store.revoked).toBe(2);
    expect(keycloak.sessionCount(SUBJECT)).toBe(0);
    expect(keycloak.credentials(SUBJECT)).toEqual([]);
    expect(keycloak.useEnrolmentLink(SUBJECT)).toBe(true);
    expect(keycloak.credentials(SUBJECT)).toEqual([{ type: 'otp', source: 'link' }]);
  });

  it('does nothing when the grant did not raise the level: the person is enrolled already (R2-S3)', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    const result = await new MfaEnrolmentJob(
      fakeStore('mfa', { raised: false }),
      keycloak,
      ISSUER,
    ).run(GRANT);

    expect(result).toEqual({ outcome: 'not_needed' });
    expect(keycloak.calls).toEqual([]);
  });

  it('maps both roles directly and asks for a security key for an HQ privileged role', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    await new MfaEnrolmentJob(fakeStore('phishing_resistant'), keycloak, ISSUER).run(GRANT);

    expect(keycloak.roles(SUBJECT)).toEqual(['ivu-mfa-phishing-resistant', 'ivu-mfa-required']);
    expect(keycloak.calls.at(-1)).toBe(`sendEnrolmentLink ${SUBJECT} webauthn-register 3600`);
  });

  it.each([
    ['the grant is no longer current', fakeStore('mfa', { current: false })],
    ['no MFA role is left', fakeStore('password')],
  ])('does nothing when %s', async (_name, store) => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    expect(await new MfaEnrolmentJob(store, keycloak, ISSUER).run(GRANT)).toEqual({
      outcome: 'not_needed',
    });
    expect(keycloak.calls).toEqual([]);
  });

  it.each([
    ['a locked account', fakeStore('mfa', { status: 'locked' })],
    [
      'an identity of another issuer (N4)',
      fakeStore('mfa', { issuer: 'https://other.example.com/realms/x' }),
    ],
  ])('skips %s', async (_name, store) => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);

    expect(await new MfaEnrolmentJob(store, keycloak, ISSUER).run(GRANT)).toEqual({
      outcome: 'no_active_account',
    });
    expect(keycloak.calls).toEqual([]);
  });

  it('can be retried after a failure without leaving a self-enrolled factor', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    const session = keycloak.startPasswordSignIn(SUBJECT).complete();
    keycloak.selfEnrol(SUBJECT, session);
    const failing = Object.create(keycloak) as FakeKeycloak;
    failing.sendEnrolmentLink = () => Promise.reject(new Error('fake mail outage'));
    const store = fakeStore('mfa');

    await expect(new MfaEnrolmentJob(store, failing, ISSUER).run(GRANT)).rejects.toThrow(
      'fake mail outage',
    );
    await new MfaEnrolmentJob(store, keycloak, ISSUER).run(GRANT);

    expect(keycloak.roles(SUBJECT)).toEqual(['ivu-mfa-required']);
    expect(keycloak.credentials(SUBJECT)).toEqual([]);
    expect(keycloak.useEnrolmentLink(SUBJECT)).toBe(true);
  });

  it('gives up after three rounds when factors keep appearing, so the job is retried', async () => {
    const keycloak = new FakeKeycloak().addUser(SUBJECT);
    // A strong session survives in this model only to keep adding codes.
    const session = keycloak.startPasswordSignIn(SUBJECT).complete();
    keycloak.beforeCall = (call) => {
      if (call === 'listSecondFactors') {
        keycloak.now = 0;
        keycloak.selfEnrolForTest(SUBJECT);
      }
    };
    void session;

    await expect(
      new MfaEnrolmentJob(fakeStore('mfa'), keycloak, ISSUER).run(GRANT),
    ).rejects.toBeInstanceOf(MfaEnrolmentRaceError);
    expect(keycloak.calls.some((call) => call.startsWith('sendEnrolmentLink'))).toBe(false);
  });

  describe('a sign-in started during the grant cannot keep a factor or a session', () => {
    const STEPS = [
      'the job starts',
      'addLoginPolicyRole',
      'endAllSessions',
      'listSecondFactors',
      'deleteCredential',
      'sendEnrolmentLink',
    ];

    it.each(
      STEPS.flatMap((step) => [[step, 'password'] as const, [step, 'password and code'] as const]),
    )('when it starts just before %s, with %s', async (startStep, method) => {
      const keycloak = new FakeKeycloak().addUser(SUBJECT);
      // The person (or someone with their password) holds a code they
      // enrolled themselves before the grant (review D2).
      if (method === 'password and code') {
        const earlier = keycloak.startPasswordSignIn(SUBJECT).complete();
        keycloak.selfEnrol(SUBJECT, earlier);
        await keycloak.endAllSessions(SUBJECT);
        keycloak.calls.length = 0;
      }
      let pending: PendingSignIn | undefined;
      let completed = false;
      const sessions: string[] = [];
      // The racer retries at every later step: finish the sign-in, then
      // try to enrol a factor from every session they hold. The fake clock
      // stays inside the 60-second kc_action window throughout.
      const attack = (): void => {
        if (pending !== undefined && !completed) {
          const session = pending.complete(method === 'password and code');
          completed = true;
          if (session !== 'refused') sessions.push(session);
        }
        for (const session of sessions) keycloak.selfEnrol(SUBJECT, session);
      };
      if (startStep === 'the job starts') pending = keycloak.startPasswordSignIn(SUBJECT);
      keycloak.beforeCall = (call) => {
        if (call === startStep && pending === undefined) {
          pending = keycloak.startPasswordSignIn(SUBJECT);
          return;
        }
        attack();
      };

      await new MfaEnrolmentJob(fakeStore('mfa'), keycloak, ISSUER).run(GRANT);
      attack();
      keycloak.beforeCall = undefined;
      // A fresh password sign-in after the job is refused too.
      expect(keycloak.startPasswordSignIn(SUBJECT).complete()).toBe('refused');

      expect(keycloak.credentials(SUBJECT).filter((c) => c.source === 'self')).toEqual([]);
      expect(keycloak.sessionCount(SUBJECT)).toBe(0);
      expect(keycloak.useEnrolmentLink(SUBJECT)).toBe(true);
      expect(keycloak.credentials(SUBJECT)).toEqual([{ type: 'otp', source: 'link' }]);
    });
  });
});

describe('login-policy sync after a revocation (milestone row 12; plugin finding 1)', () => {
  it('removes both roles when no MFA role is left', async () => {
    const keycloak = new FakeKeycloak()
      .addUser(SUBJECT)
      .mapRole(SUBJECT, 'ivu-mfa-phishing-resistant')
      .mapRole(SUBJECT, 'ivu-mfa-required');

    await new LoginPolicySyncJob(fakeStore('password'), keycloak, ISSUER).run(GRANT);

    expect(keycloak.effectiveRoles(SUBJECT)).toEqual([]);
  });

  it('never drops to password-only when only the composite role carried ivu-mfa-required', async () => {
    // An older mapping: only the composite, so ivu-mfa-required is
    // effective only through it.
    const keycloak = new FakeKeycloak()
      .addUser(SUBJECT)
      .mapRole(SUBJECT, 'ivu-mfa-phishing-resistant');
    const effectiveDuring: string[][] = [];
    keycloak.beforeCall = () => effectiveDuring.push(keycloak.effectiveRoles(SUBJECT));

    await new LoginPolicySyncJob(fakeStore('mfa'), keycloak, ISSUER).run(GRANT);
    effectiveDuring.push(keycloak.effectiveRoles(SUBJECT));

    expect(keycloak.calls).toEqual([
      `addLoginPolicyRole ${SUBJECT} ivu-mfa-required`,
      `removeLoginPolicyRole ${SUBJECT} ivu-mfa-phishing-resistant`,
    ]);
    expect(keycloak.roles(SUBJECT)).toEqual(['ivu-mfa-required']);
    expect(effectiveDuring.every((roles) => roles.includes('ivu-mfa-required'))).toBe(true);
    expect(keycloak.startPasswordSignIn(SUBJECT).complete()).toBe('refused');
  });

  it('leaves a phishing-resistant person alone', async () => {
    const keycloak = new FakeKeycloak()
      .addUser(SUBJECT)
      .mapRole(SUBJECT, 'ivu-mfa-phishing-resistant');

    await new LoginPolicySyncJob(fakeStore('phishing_resistant'), keycloak, ISSUER).run(GRANT);

    expect(keycloak.calls).toEqual([]);
  });
});
