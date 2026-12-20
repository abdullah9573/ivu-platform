import { randomUUID } from 'node:crypto';
import type {
  EnrolmentAction,
  IdentityProviderAdmin,
  LoginPolicyRole,
  IdentityProviderSession,
  SecondFactor,
  StaffUserData,
  StaffUserRefusal,
} from '../keycloak-identity-admin.js';

// A fake of the Keycloak realm for the identity-job tests. It models the
// realm rules the MFA enrolment job relies on (decision log 2026-12-17,
// "second-factor enrolment" and "no path to skip MFA"; docker/README.md
// "Enrolment check"), so a test can interleave a racing sign-in with every
// step of the job:
//
// - realm roles are mapped directly; `ivu-mfa-phishing-resistant` is a
//   composite that includes `ivu-mfa-required`, so a user's EFFECTIVE roles
//   are their direct roles plus those composites (plugin finding 1);
// - a user whose effective roles hold `ivu-mfa-required` finishes a sign-in
//   only with a second factor they already have; the role is checked when
//   the flow completes, not when it starts; a disabled user never signs in;
// - a factor can be self-enrolled (`kc_action`) only from a live session
//   whose sign-in is at most 60 seconds old (`max_auth_age`);
// - the admin enrolment link adds a factor once, until it expires;
// - ending all sessions removes every session;
// - staff provisioning (Milestone 1 task 3): an email belongs to at most one
//   user (realm emailAsUsername, no duplicate emails), a staff user carries
//   the admin-only person-id attribute, and the setup link sets a password
//   and a one-time code once, until it expires.

interface FakeCredential {
  readonly type: string;
  readonly source: 'self' | 'link';
}

interface FakeUser {
  /** Directly mapped realm roles. */
  readonly roles: Set<string>;
  enabled: boolean;
  readonly credentials: Map<string, FakeCredential>;
  readonly sessions: Map<string, { readonly authenticatedAt: number; readonly strong: boolean }>;
  link: { readonly action: EnrolmentAction; readonly expiresAt: number } | undefined;
  email: string | undefined;
  personId: string | undefined;
  hasPassword: boolean;
  /** Set only by completing the emailed setup link (VERIFY_EMAIL), never on create (R3-5). */
  emailVerified: boolean;
  setupLink: { readonly expiresAt: number } | undefined;
}

/** A started sign-in that finishes later. */
export interface PendingSignIn {
  /** Finishes the flow now; returns the session id, or `refused`. */
  complete(withFactor?: boolean): string | 'refused';
}

/** In-memory Keycloak realm model and IdentityProviderAdmin fake. */
export class FakeKeycloak implements IdentityProviderAdmin {
  /** Admin calls in order, as `method subject[ detail]`. */
  readonly calls: string[] = [];
  /** Runs before every admin call: tests interleave racing user actions here. */
  beforeCall: ((method: string) => void) | undefined;
  /** Fake clock in milliseconds. */
  now = 0;
  private readonly users = new Map<string, FakeUser>();

  addUser(
    subject: string,
    options: { readonly email?: string; readonly personId?: string } = {},
  ): this {
    this.users.set(subject, {
      roles: new Set(),
      enabled: true,
      credentials: new Map(),
      sessions: new Map(),
      link: undefined,
      email: options.email?.toLowerCase(),
      personId: options.personId,
      hasPassword: true,
      emailVerified: true,
      setupLink: undefined,
    });
    return this;
  }

  /** Every user id, for checking that provisioning created exactly one. */
  subjects(): string[] {
    return [...this.users.keys()];
  }

  /** The user's email and person-id attribute (test assertions). */
  profile(subject: string): {
    readonly email?: string;
    readonly personId?: string;
    readonly emailVerified: boolean;
  } {
    const user = this.user(subject);
    return {
      ...(user.email === undefined ? {} : { email: user.email }),
      ...(user.personId === undefined ? {} : { personId: user.personId }),
      emailVerified: user.emailVerified,
    };
  }

  /** The person opens the emailed setup link: a password and a one-time code are set. */
  useSetupLink(subject: string): boolean {
    const user = this.user(subject);
    if (user.setupLink === undefined || this.now > user.setupLink.expiresAt) return false;
    user.hasPassword = true;
    user.emailVerified = true;
    user.credentials.set(randomUUID(), { type: 'otp', source: 'link' });
    user.setupLink = undefined;
    return true;
  }

  /** Directly mapped roles. */
  roles(subject: string): string[] {
    return [...this.user(subject).roles].sort();
  }

  /** Effective roles: direct roles plus the composite's contents. */
  effectiveRoles(subject: string): string[] {
    const direct = this.user(subject).roles;
    const effective = new Set(direct);
    if (direct.has('ivu-mfa-phishing-resistant')) effective.add('ivu-mfa-required');
    return [...effective].sort();
  }

  isEnabled(subject: string): boolean {
    return this.user(subject).enabled;
  }

  credentials(subject: string): FakeCredential[] {
    return [...this.user(subject).credentials.values()];
  }

  sessionCount(subject: string): number {
    return this.user(subject).sessions.size;
  }

  /** A password sign-in that starts now and finishes when `complete` is called. */
  startPasswordSignIn(subject: string): PendingSignIn {
    const user = this.user(subject);
    return {
      complete: (withFactor = false) => {
        if (!user.enabled) return 'refused';
        const needsFactor = this.effectiveRoles(subject).includes('ivu-mfa-required');
        const hasFactor = [...user.credentials.values()].length > 0;
        if (needsFactor && !(withFactor && hasFactor)) return 'refused';
        if (withFactor && !hasFactor) return 'refused';
        const sessionId = randomUUID();
        user.sessions.set(sessionId, { authenticatedAt: this.now, strong: withFactor });
        return sessionId;
      },
    };
  }

  /** `kc_action=CONFIGURE_TOTP` from a session; returns whether a factor was added. */
  selfEnrol(subject: string, sessionId: string): boolean {
    const user = this.user(subject);
    const session = user.sessions.get(sessionId);
    if (session === undefined || this.now - session.authenticatedAt > 60_000) return false;
    user.credentials.set(randomUUID(), { type: 'otp', source: 'self' });
    return true;
  }

  /** The person opens the emailed enrolment link; returns whether a factor was added. */
  useEnrolmentLink(subject: string): boolean {
    const user = this.user(subject);
    if (user.link === undefined || this.now > user.link.expiresAt) return false;
    const type = user.link.action === 'CONFIGURE_TOTP' ? 'otp' : 'webauthn';
    user.credentials.set(randomUUID(), { type, source: 'link' });
    user.link = undefined;
    return true;
  }

  addLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void> {
    this.record('addLoginPolicyRole', subject, role);
    this.user(subject).roles.add(role);
    return Promise.resolve();
  }

  removeLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void> {
    this.record('removeLoginPolicyRole', subject, role);
    this.user(subject).roles.delete(role);
    return Promise.resolve();
  }

  endAllSessions(subject: string): Promise<void> {
    this.record('endAllSessions', subject);
    this.user(subject).sessions.clear();
    return Promise.resolve();
  }

  listSecondFactors(subject: string): Promise<readonly SecondFactor[]> {
    this.record('listSecondFactors', subject);
    return Promise.resolve(
      [...this.user(subject).credentials.entries()].map(([id, credential]) => ({
        id,
        type: credential.type,
      })),
    );
  }

  deleteCredential(subject: string, credentialId: string): Promise<void> {
    this.record('deleteCredential', subject);
    this.user(subject).credentials.delete(credentialId);
    return Promise.resolve();
  }

  sendEnrolmentLink(
    subject: string,
    action: EnrolmentAction,
    lifespanSeconds: number,
  ): Promise<void> {
    this.record('sendEnrolmentLink', subject, `${action} ${lifespanSeconds}`);
    this.user(subject).link = { action, expiresAt: this.now + lifespanSeconds * 1000 };
    return Promise.resolve();
  }

  disableUser(subject: string): Promise<void> {
    this.record('disableUser', subject);
    this.user(subject).enabled = false;
    return Promise.resolve();
  }

  findStaffUser(personId: string): Promise<string | undefined> {
    this.record('findStaffUser', personId);
    const found = [...this.users.entries()].filter(([, user]) => user.personId === personId);
    if (found.length > 1) return Promise.reject(new Error('two users for one person'));
    return Promise.resolve(found[0]?.[0]);
  }

  createStaffUser(user: StaffUserData): Promise<{ readonly subject: string } | StaffUserRefusal> {
    this.record('createStaffUser', user.personId);
    // Keycloak's person-name rule (user profile), as the realm applies it.
    if (/[<>&"$%!#?\u00A7;*~/\\|^=[\]{}()]/.test(`${user.givenName}${user.familyName}`)) {
      return Promise.resolve('profile_invalid');
    }
    const email = user.email.toLowerCase();
    if ([...this.users.values()].some((existing) => existing.email === email)) {
      return Promise.resolve('email_in_use');
    }
    const subject = randomUUID();
    this.addUser(subject, { email, personId: user.personId });
    this.user(subject).hasPassword = false;
    // As the real adapter: an administrator-typed email is created
    // unverified (its request body is checked in keycloak-identity-admin.spec.ts).
    this.user(subject).emailVerified = false;
    return Promise.resolve({ subject });
  }

  listSessions(subject: string): Promise<readonly IdentityProviderSession[]> {
    this.record('listSessions', subject);
    return Promise.resolve(
      [...this.user(subject).sessions.entries()].map(([id, session]) => ({
        id,
        startedAt: new Date(session.authenticatedAt),
      })),
    );
  }

  endSession(sessionId: string): Promise<void> {
    this.record('endSession', sessionId);
    for (const user of this.users.values()) user.sessions.delete(sessionId);
    return Promise.resolve();
  }

  /** The user's session ids (test assertions). */
  sessionIds(subject: string): string[] {
    return [...this.user(subject).sessions.keys()];
  }

  hasPassword(subject: string): Promise<boolean> {
    this.record('hasPassword', subject);
    return Promise.resolve(this.user(subject).hasPassword);
  }

  sendAccountSetupLink(subject: string, lifespanSeconds: number): Promise<void> {
    this.record('sendAccountSetupLink', subject, String(lifespanSeconds));
    this.user(subject).setupLink = { expiresAt: this.now + lifespanSeconds * 1000 };
    return Promise.resolve();
  }

  /** Adds a self-enrolled factor directly, modelling an endless enrolment race (test setup). */
  selfEnrolForTest(subject: string): void {
    this.user(subject).credentials.set(randomUUID(), { type: 'otp', source: 'self' });
  }

  /** Maps a role directly without recording an admin call (test setup). */
  mapRole(subject: string, role: LoginPolicyRole): this {
    this.user(subject).roles.add(role);
    return this;
  }

  private record(method: string, subject: string, detail?: string): void {
    this.beforeCall?.(method);
    this.calls.push(
      detail === undefined ? `${method} ${subject}` : `${method} ${subject} ${detail}`,
    );
  }

  private user(subject: string): FakeUser {
    const user = this.users.get(subject);
    if (user === undefined) throw new Error('unknown fake user');
    return user;
  }
}
