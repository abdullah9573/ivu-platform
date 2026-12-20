import {
  IdentityProviderError,
  KEYCLOAK_ID,
  KeycloakIdentityProviderSessions,
  type IdentityProviderSessions,
} from './identity-provider-sessions.js';

// What the identity jobs change in Keycloak (Milestone 0 task 12; decision
// log 2026-12-17 "Task 12 rule", 2026-12-18 owner decisions on the emailed
// enrolment link and self-enrolled one-time codes; threat model IDN-1,
// IDN-4). Only the identity jobs hold this adapter: its client,
// `ivu-api-identity-admin`, has realm-management `manage-users`, so its
// secret is read only by the job runner under its own config key
// (parseIdentityJobConfig), never by the API.
//
// Keycloak 26 admin REST API, all under /admin/realms/{realm}/users/{id}:
//   GET    role-mappings/realm            realm roles of the user
//   GET    role-mappings/realm/available  realm roles that can be added
//   POST   role-mappings/realm            add roles (body: [{id, name}])
//   DELETE role-mappings/realm            remove roles (body: [{id, name}])
//   GET    credentials                    the user's credentials (id, type)
//   DELETE credentials/{credentialId}     remove one credential
//   PUT    execute-actions-email          email a link that runs required
//                                         actions (?lifespan, ?client_id)
//   POST   logout                         end every session (task 11)
//   PUT    (the user itself)              `{"enabled": false}` disables the
//                                         user on offboarding (review N3)
// and, for staff provisioning (Milestone 1 task 3), under /users:
//   GET    ?q=ivu_person_id:{id}&exact=true  the user made for one IVU person
//   POST   (the collection)               create a user; 201 with its id in
//                                         `Location`, 409 when the email (the
//                                         username, realm emailAsUsername) is
//                                         taken
// and, for the sign-out job (task 3 review B1):
//   GET    users/{id}/sessions            the user's sessions (id, start in ms)
//   DELETE /admin/realms/{realm}/sessions/{session}  end one session
// A staff user is found only by the admin-only `ivu_person_id` attribute
// (realm user profile), never by email (decision log 2026-12-19, Q3).
// Response bodies are read only where the API returns the data we need, and
// never copied into errors or logs.
//
// keycloak-identity-admin.live.int.spec.ts tests this adapter against the
// pinned Keycloak image with the repository's realm (opt-in,
// IVU_KEYCLOAK_LIVE_TEST=1; task 14): role mappings, credentials, the
// enrolment email and its one-hour lifespan, disabling, ending sessions.

/** Realm roles that only steer the login flow (decision log 2026-12-17); never in tokens. */
export type LoginPolicyRole = 'ivu-mfa-required' | 'ivu-mfa-phishing-resistant';

/** Required actions an enrolment link may run (realm requiredActions). */
export type EnrolmentAction = 'CONFIGURE_TOTP' | 'webauthn-register';

/** Keycloak credential types that are second factors. */
export const SECOND_FACTOR_TYPES: readonly string[] = [
  'otp',
  'webauthn',
  'webauthn-passwordless',
  'recovery-authn-codes',
];

/** One second factor of a user. */
export interface SecondFactor {
  readonly id: string;
  readonly type: string;
}

/** The identity provider operations the identity jobs need. */
export interface IdentityProviderAdmin extends IdentityProviderSessions {
  /** Adds a login-policy role; nothing happens if the user already has it. */
  addLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void>;
  /** Removes a login-policy role; nothing happens if the user does not have it. */
  removeLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void>;
  /** The user's second factors (one-time code, security key, passkey, recovery codes). */
  listSecondFactors(subject: string): Promise<readonly SecondFactor[]>;
  /** Deletes one credential; an already deleted one counts as done. */
  deleteCredential(subject: string, credentialId: string): Promise<void>;
  /**
   * Emails the admin enrolment link (`execute-actions-email`). The link runs
   * the action once and expires after `lifespanSeconds`.
   */
  sendEnrolmentLink(
    subject: string,
    action: EnrolmentAction,
    lifespanSeconds: number,
  ): Promise<void>;
  /** Disables the user, so no new sign-in can start (offboarding, review N3). */
  disableUser(subject: string): Promise<void>;
  /**
   * The Keycloak user made for an IVU person, found only by the admin-only
   * `ivu_person_id` attribute (never by email, Q3); undefined if none.
   */
  findStaffUser(personId: string): Promise<string | undefined>;
  /**
   * Creates the Keycloak user of an administrator-created person: enabled,
   * email NOT verified (an administrator typed it, review S3), the person
   * id as `ivu_person_id`. Returns its id, `email_in_use` when Keycloak
   * already has a user with this email (the caller never links to that
   * user), or `profile_invalid` when Keycloak's user profile refuses a value
   * (400; task 3 security review N1): neither succeeds on a retry.
   */
  createStaffUser(user: StaffUserData): Promise<{ readonly subject: string } | StaffUserRefusal>;
  /** The user's sessions with their start time (sign-out job, task 3 review B1). */
  listSessions(subject: string): Promise<readonly IdentityProviderSession[]>;
  /** Ends one session; an already ended one counts as done. */
  endSession(sessionId: string): Promise<void>;
  /** True once the user has set a password (the account setup is done). */
  hasPassword(subject: string): Promise<boolean>;
  /**
   * Emails the account setup link (`execute-actions-email`: verify the
   * email, set a password, enrol a one-time code), valid `lifespanSeconds`.
   */
  sendAccountSetupLink(subject: string, lifespanSeconds: number): Promise<void>;
}

/** Why Keycloak refused to create a staff user; neither changes on a retry. */
export type StaffUserRefusal = 'email_in_use' | 'profile_invalid';

/** One Keycloak session of a user. */
export interface IdentityProviderSession {
  readonly id: string;
  /** When the session started (Keycloak `start`, epoch milliseconds). */
  readonly startedAt: Date;
}

/** Keycloak session ids: opaque, as the `sid` claim (the session denylist's format). */
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** What Keycloak gets for a new staff user (decrypted in the worker only, never logged). */
export interface StaffUserData {
  readonly personId: string;
  readonly email: string;
  readonly givenName: string;
  readonly familyName: string;
}

/** The admin-only user attribute holding the IVU person id (realm user profile). */
export const PERSON_ID_ATTRIBUTE = 'ivu_person_id';

/**
 * The setup link's actions, in order: prove the administrator-typed email
 * (Keycloak 26.8 marks an email verified only through this action), set a
 * password, enrol a one-time code (the staff client needs a second factor on
 * every sign-in; a factor is never enrolled during sign-in).
 */
export const ACCOUNT_SETUP_ACTIONS: readonly string[] = [
  'VERIFY_EMAIL',
  'UPDATE_PASSWORD',
  'CONFIGURE_TOTP',
];

/** Injection token for the IdentityProviderAdmin (identity jobs only). */
export const IDENTITY_PROVIDER_ADMIN = Symbol('IDENTITY_PROVIDER_ADMIN');

const LOGIN_POLICY_ROLES: readonly string[] = ['ivu-mfa-required', 'ivu-mfa-phishing-resistant'];
const ENROLMENT_ACTIONS: readonly string[] = ['CONFIGURE_TOTP', 'webauthn-register'];
/** The client the enrolment link signs in to (the staff portal). */
const ENROLMENT_CLIENT_ID = 'ivu-staff';
/** IVU person ids are lower-case UUIDs (the realm's attribute pattern). */
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface RoleRepresentation {
  readonly id: string;
  readonly name: string;
}

/** Keycloak implementation of IdentityProviderAdmin. */
export class KeycloakIdentityAdmin
  extends KeycloakIdentityProviderSessions
  implements IdentityProviderAdmin
{
  async addLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void> {
    this.checkSubject(subject);
    if (!LOGIN_POLICY_ROLES.includes(role)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    const mapped = await this.realmRoles(token, subject, 'role-mappings/realm');
    if (mapped.some((candidate) => candidate.name === role)) return;
    const available = await this.realmRoles(token, subject, 'role-mappings/realm/available');
    const target = available.find((candidate) => candidate.name === role);
    if (target === undefined) throw new IdentityProviderError('role');
    await this.expect(
      token,
      'POST',
      `${this.userPath(subject)}/role-mappings/realm`,
      [204],
      'role',
      [{ id: target.id, name: target.name }],
    );
  }

  async removeLoginPolicyRole(subject: string, role: LoginPolicyRole): Promise<void> {
    this.checkSubject(subject);
    if (!LOGIN_POLICY_ROLES.includes(role)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    const mapped = await this.realmRoles(token, subject, 'role-mappings/realm');
    const target = mapped.find((candidate) => candidate.name === role);
    if (target === undefined) return;
    await this.expect(
      token,
      'DELETE',
      `${this.userPath(subject)}/role-mappings/realm`,
      [204],
      'role',
      [{ id: target.id, name: target.name }],
    );
  }

  async listSecondFactors(subject: string): Promise<readonly SecondFactor[]> {
    this.checkSubject(subject);
    const token = await this.adminToken();
    const body = await this.getJson(token, `${this.userPath(subject)}/credentials`, 'credentials');
    if (!Array.isArray(body)) throw new IdentityProviderError('response');
    return body
      .filter(
        (item): item is { id: string; type: string } =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as { id?: unknown }).id === 'string' &&
          typeof (item as { type?: unknown }).type === 'string',
      )
      .filter((item) => SECOND_FACTOR_TYPES.includes(item.type))
      .map((item) => ({ id: item.id, type: item.type }));
  }

  async deleteCredential(subject: string, credentialId: string): Promise<void> {
    this.checkSubject(subject);
    if (!KEYCLOAK_ID.test(credentialId)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    // 404: already deleted (a retried job), which is the wanted state.
    await this.expect(
      token,
      'DELETE',
      `${this.userPath(subject)}/credentials/${credentialId}`,
      [204, 404],
      'credentials',
    );
  }

  async sendEnrolmentLink(
    subject: string,
    action: EnrolmentAction,
    lifespanSeconds: number,
  ): Promise<void> {
    this.checkSubject(subject);
    if (
      !ENROLMENT_ACTIONS.includes(action) ||
      !Number.isInteger(lifespanSeconds) ||
      lifespanSeconds < 60 ||
      lifespanSeconds > 3_600
    ) {
      throw new IdentityProviderError('configuration');
    }
    const token = await this.adminToken();
    const query = new URLSearchParams({
      lifespan: String(lifespanSeconds),
      client_id: ENROLMENT_CLIENT_ID,
    });
    await this.expect(
      token,
      'PUT',
      `${this.userPath(subject)}/execute-actions-email?${query.toString()}`,
      [204],
      'enrolment',
      [action],
    );
  }

  async disableUser(subject: string): Promise<void> {
    this.checkSubject(subject);
    const token = await this.adminToken();
    await this.expect(token, 'PUT', this.userPath(subject), [204], 'user', { enabled: false });
  }

  async findStaffUser(personId: string): Promise<string | undefined> {
    if (!PERSON_ID.test(personId)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    const query = new URLSearchParams({
      q: `${PERSON_ID_ATTRIBUTE}:${personId}`,
      exact: 'true',
      briefRepresentation: 'false',
      max: '2',
    });
    const body = await this.getJson(token, `${this.usersPath()}?${query.toString()}`, 'user');
    if (!Array.isArray(body)) throw new IdentityProviderError('response');
    // Keycloak's search is checked again here: only a user whose attribute
    // holds exactly this one id counts.
    const matches = body.filter((item): item is { id: string } => {
      if (typeof item !== 'object' || item === null) return false;
      const { id, attributes } = item as { id?: unknown; attributes?: unknown };
      const values =
        typeof attributes === 'object' && attributes !== null
          ? (attributes as Record<string, unknown>)[PERSON_ID_ATTRIBUTE]
          : undefined;
      return (
        typeof id === 'string' &&
        KEYCLOAK_ID.test(id) &&
        Array.isArray(values) &&
        values.length === 1 &&
        values[0] === personId
      );
    });
    // Two users for one person must never be resolved by guessing.
    if (matches.length > 1) throw new IdentityProviderError('user');
    return matches[0]?.id;
  }

  async createStaffUser(
    user: StaffUserData,
  ): Promise<{ readonly subject: string } | StaffUserRefusal> {
    if (!PERSON_ID.test(user.personId)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    const response = await this.fetch(this.usersPath(), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        firstName: user.givenName,
        lastName: user.familyName,
        enabled: true,
        emailVerified: false,
        attributes: { [PERSON_ID_ATTRIBUTE]: [user.personId] },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await response.body?.cancel();
    if (response.status === 409) return 'email_in_use';
    if (response.status === 400) return 'profile_invalid';
    if (response.status !== 201) throw new IdentityProviderError('user', response.status);
    // The new user's id is the last segment of `Location`, under this
    // realm's users path. Keycloak builds the URL from its own host name,
    // which may be the front-end one, so only the path is compared; anything
    // else is refused rather than trusted.
    const path = URL.parse(response.headers.get('location') ?? '')?.pathname;
    if (path === undefined) throw new IdentityProviderError('response');
    const prefix = `/admin/realms/${encodeURIComponent(this.realm)}/users/`;
    const at = path.lastIndexOf(prefix);
    const subject = at < 0 ? '' : path.slice(at + prefix.length);
    if (!KEYCLOAK_ID.test(subject)) throw new IdentityProviderError('response');
    return { subject };
  }

  async listSessions(subject: string): Promise<readonly IdentityProviderSession[]> {
    this.checkSubject(subject);
    const token = await this.adminToken();
    const body = await this.getJson(token, `${this.userPath(subject)}/sessions`, 'logout');
    if (!Array.isArray(body)) throw new IdentityProviderError('response');
    return body.map((item) => {
      const { id, start } = (item ?? {}) as { id?: unknown; start?: unknown };
      // A session we cannot read is never guessed about: the job fails and retries.
      if (typeof id !== 'string' || !SESSION_ID.test(id) || typeof start !== 'number') {
        throw new IdentityProviderError('response');
      }
      return { id, startedAt: new Date(start) };
    });
  }

  async endSession(sessionId: string): Promise<void> {
    if (!SESSION_ID.test(sessionId)) throw new IdentityProviderError('configuration');
    const token = await this.adminToken();
    // 404: already ended (logged out, expired or a retried job).
    await this.expect(
      token,
      'DELETE',
      `${this.base}/admin/realms/${encodeURIComponent(this.realm)}/sessions/${encodeURIComponent(sessionId)}`,
      [204, 404],
      'logout',
    );
  }

  async hasPassword(subject: string): Promise<boolean> {
    this.checkSubject(subject);
    const token = await this.adminToken();
    const body = await this.getJson(token, `${this.userPath(subject)}/credentials`, 'credentials');
    if (!Array.isArray(body)) throw new IdentityProviderError('response');
    return body.some(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        (item as { type?: unknown }).type === 'password',
    );
  }

  async sendAccountSetupLink(subject: string, lifespanSeconds: number): Promise<void> {
    this.checkSubject(subject);
    if (!Number.isInteger(lifespanSeconds) || lifespanSeconds < 60 || lifespanSeconds > 3_600) {
      throw new IdentityProviderError('configuration');
    }
    const token = await this.adminToken();
    const query = new URLSearchParams({
      lifespan: String(lifespanSeconds),
      client_id: ENROLMENT_CLIENT_ID,
    });
    await this.expect(
      token,
      'PUT',
      `${this.userPath(subject)}/execute-actions-email?${query.toString()}`,
      [204],
      'enrolment',
      [...ACCOUNT_SETUP_ACTIONS],
    );
  }

  private usersPath(): string {
    return `${this.base}/admin/realms/${encodeURIComponent(this.realm)}/users`;
  }

  private checkSubject(subject: string): void {
    if (!KEYCLOAK_ID.test(subject)) throw new IdentityProviderError('configuration');
  }

  private userPath(subject: string): string {
    return `${this.usersPath()}/${subject}`;
  }

  private async realmRoles(
    token: string,
    subject: string,
    path: 'role-mappings/realm' | 'role-mappings/realm/available',
  ): Promise<RoleRepresentation[]> {
    const body = await this.getJson(token, `${this.userPath(subject)}/${path}`, 'role');
    if (!Array.isArray(body)) throw new IdentityProviderError('response');
    return body.filter(
      (item): item is RoleRepresentation =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { id?: unknown }).id === 'string' &&
        typeof (item as { name?: unknown }).name === 'string',
    );
  }

  private async getJson(
    token: string,
    url: string,
    step: IdentityProviderError['step'],
  ): Promise<unknown> {
    const response = await this.fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new IdentityProviderError(step, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new IdentityProviderError('response');
    }
  }

  private async expect(
    token: string,
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    statuses: readonly number[],
    step: IdentityProviderError['step'],
    body?: unknown,
  ): Promise<void> {
    const response = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    await response.body?.cancel();
    if (!statuses.includes(response.status)) throw new IdentityProviderError(step, response.status);
  }
}
