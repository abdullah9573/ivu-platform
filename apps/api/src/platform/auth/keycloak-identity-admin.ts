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
}

/** Injection token for the IdentityProviderAdmin (identity jobs only). */
export const IDENTITY_PROVIDER_ADMIN = Symbol('IDENTITY_PROVIDER_ADMIN');

const LOGIN_POLICY_ROLES: readonly string[] = ['ivu-mfa-required', 'ivu-mfa-phishing-resistant'];
const ENROLMENT_ACTIONS: readonly string[] = ['CONFIGURE_TOTP', 'webauthn-register'];
/** The client the enrolment link signs in to (the staff portal). */
const ENROLMENT_CLIENT_ID = 'ivu-staff';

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

  private checkSubject(subject: string): void {
    if (!KEYCLOAK_ID.test(subject)) throw new IdentityProviderError('configuration');
  }

  private userPath(subject: string): string {
    return `${this.base}/admin/realms/${encodeURIComponent(this.realm)}/users/${subject}`;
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
