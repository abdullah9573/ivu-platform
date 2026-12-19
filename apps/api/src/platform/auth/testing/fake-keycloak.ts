import { randomUUID } from 'node:crypto';
import type {
  EnrolmentAction,
  IdentityProviderAdmin,
  LoginPolicyRole,
  SecondFactor,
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
// - ending all sessions removes every session.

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

  addUser(subject: string): this {
    this.users.set(subject, {
      roles: new Set(),
      enabled: true,
      credentials: new Map(),
      sessions: new Map(),
      link: undefined,
    });
    return this;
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
