/**
 * Ends a person's sessions at the identity provider (SEC-01, OPS-05, threat
 * model IDN-4): offboarding disables the account in `core.accounts` and calls
 * this, so refresh tokens stop working at once. Access tokens still alive are
 * refused because the guard reads the account status on every request.
 */
export interface IdentityProviderSessions {
  /** Ends every session of the Keycloak user `subject` (its `sub`). */
  endAllSessions(subject: string): Promise<void>;
}

export const IDENTITY_PROVIDER_SESSIONS = Symbol('IDENTITY_PROVIDER_SESSIONS');

export class IdentityProviderError extends Error {
  override readonly name = 'IdentityProviderError';

  constructor(
    readonly step:
      | 'configuration'
      | 'token'
      | 'logout'
      | 'role'
      | 'credentials'
      | 'enrolment'
      | 'user'
      | 'response',
    readonly status?: number,
  ) {
    super(`Identity provider call failed at ${step}${status === undefined ? '' : ` (${status})`}`);
  }
}

export interface KeycloakSessionsOptions {
  /** The realm key set URL (AUTH_JWKS_URI): reachable from the API. */
  readonly jwksUri: string;
  readonly clientId: string;
  readonly clientSecret: string | undefined;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

// Keycloak user IDs are UUIDs; anything else could change the admin URL path.
export const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWKS_PATH =
  /^(?<base>https?:\/\/.+)\/realms\/(?<realm>[^/]+)\/protocol\/openid-connect\/certs$/;

/**
 * Keycloak implementation: a client-credentials token for the
 * `ivu-api-identity-admin` client, then
 * `POST /admin/realms/{realm}/users/{id}/logout`. Response bodies are never
 * read into errors or logs.
 *
 * The client holds realm-management `manage-users`, the narrowest permission
 * Keycloak accepts for this endpoint (it calls requireManage(user); admin
 * permissions v2 has no logout-only scope). That credential can change any
 * user of the realm, so its secret is NOT an API setting: only the identity
 * jobs (offboarding and MFA enrolment) receive it, under their own key
 * IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET (parseIdentityJobConfig), from Secrets
 * Manager, rotated on a schedule (decision log 2026-12-17). The jobs use the
 * subclass KeycloakIdentityAdmin.
 */
export class KeycloakIdentityProviderSessions implements IdentityProviderSessions {
  protected readonly base: string;
  protected readonly realm: string;
  protected readonly fetch: typeof globalThis.fetch;
  protected readonly timeoutMs: number;

  constructor(protected readonly options: KeycloakSessionsOptions) {
    const match = JWKS_PATH.exec(options.jwksUri);
    if (match?.groups?.base === undefined || match.groups.realm === undefined) {
      throw new IdentityProviderError('configuration');
    }
    this.base = match.groups.base;
    this.realm = match.groups.realm;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async endAllSessions(subject: string): Promise<void> {
    if (!KEYCLOAK_ID.test(subject) || this.options.clientSecret === undefined) {
      throw new IdentityProviderError('configuration');
    }
    const token = await this.adminToken(this.options.clientSecret);
    const realm = encodeURIComponent(this.realm);
    const response = await this.fetch(
      `${this.base}/admin/realms/${realm}/users/${subject}/logout`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    await response.body?.cancel();
    if (response.status !== 204) throw new IdentityProviderError('logout', response.status);
  }

  /** A client-credentials token of the admin client; throws without a secret. */
  protected async adminToken(
    secret: string | undefined = this.options.clientSecret,
  ): Promise<string> {
    if (secret === undefined) throw new IdentityProviderError('configuration');
    const realm = encodeURIComponent(this.realm);
    const credentials = Buffer.from(
      `${encodeURIComponent(this.options.clientId)}:${encodeURIComponent(secret)}`,
    ).toString('base64');
    const response = await this.fetch(
      `${this.base}/realms/${realm}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${credentials}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new IdentityProviderError('token', response.status);
    }
    const body = (await response.json()) as { access_token?: unknown };
    if (typeof body.access_token !== 'string') throw new IdentityProviderError('token');
    return body.access_token;
  }
}
