import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWTPayload,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from 'jose';

/**
 * Signs Keycloak-shaped tokens for tests with keys generated at test time.
 * No key material is ever stored in the repository.
 */
export const TEST_ISSUER = 'http://localhost:8180/realms/ivu';
export const TEST_KID = 'test-key-1';
/** Fixed test time: 2030-01-01T00:00:00Z. */
export const TEST_NOW = new Date('2030-01-01T00:00:00Z');
export const TEST_NOW_SECONDS = Math.floor(TEST_NOW.getTime() / 1000);

export interface TokenOptions {
  readonly header?: Record<string, unknown>;
  readonly claims?: Record<string, unknown>;
  /** Claims to delete from the defaults. */
  readonly omit?: readonly string[];
  /** Sign with this key instead of the published one. */
  readonly key?: CryptoKey;
  readonly alg?: string;
}

export class TokenFactory {
  private constructor(
    private readonly privateKey: CryptoKey,
    /** Same kid as the published key, but a different key pair. */
    readonly impostorKey: CryptoKey,
    /** An ES256 key published under its own kid. */
    readonly ecKey: CryptoKey,
    readonly keySet: JWTVerifyGetKey,
    /** The published public keys, for a test that serves them over HTTP (task 14). */
    readonly jwks: JSONWebKeySet,
  ) {}

  static async create(): Promise<TokenFactory> {
    const rsa = await generateKeyPair('RS256');
    const impostor = await generateKeyPair('RS256');
    const ec = await generateKeyPair('ES256');
    const jwks: JSONWebKeySet = {
      keys: [
        { ...(await exportJWK(rsa.publicKey)), kid: TEST_KID, alg: 'RS256', use: 'sig' },
        { ...(await exportJWK(ec.publicKey)), kid: 'test-key-ec', alg: 'ES256', use: 'sig' },
      ],
    };
    const keySet = createLocalJWKSet(jwks);
    return new TokenFactory(rsa.privateKey, impostor.privateKey, ec.privateKey, keySet, jwks);
  }

  /** A person access token as Keycloak issues it for the applicant client. */
  person(options: TokenOptions = {}): Promise<string> {
    return this.sign(
      {
        exp: TEST_NOW_SECONDS + 240,
        iat: TEST_NOW_SECONDS - 60,
        auth_time: TEST_NOW_SECONDS - 61,
        jti: 'onrtac:00000000-0000-4000-8000-000000000001',
        iss: TEST_ISSUER,
        aud: 'ivu-api',
        sub: '00000000-0000-4000-8000-00000000a001',
        typ: 'Bearer',
        azp: 'ivu-applicant',
        sid: 'fake-session-1',
        acr: 'pwd',
        amr: ['pwd'],
        scope: 'openid',
      },
      options,
    );
  }

  /** A service access token as Keycloak issues it for the worker client. */
  service(options: TokenOptions = {}): Promise<string> {
    return this.sign(
      {
        exp: TEST_NOW_SECONDS + 240,
        iat: TEST_NOW_SECONDS - 60,
        jti: 'trrtcc:00000000-0000-4000-8000-000000000002',
        iss: TEST_ISSUER,
        aud: 'ivu-api-service',
        sub: '00000000-0000-4000-8000-00000000b001',
        typ: 'Bearer',
        azp: 'ivu-worker',
        scope: '',
      },
      options,
    );
  }

  /** An ID token: header typ JWT and payload typ ID, audience = client. */
  idToken(options: TokenOptions = {}): Promise<string> {
    return this.sign(
      {
        exp: TEST_NOW_SECONDS + 240,
        iat: TEST_NOW_SECONDS - 60,
        auth_time: TEST_NOW_SECONDS - 61,
        iss: TEST_ISSUER,
        aud: 'ivu-applicant',
        sub: '00000000-0000-4000-8000-00000000a001',
        typ: 'ID',
        azp: 'ivu-applicant',
        sid: 'fake-session-1',
        acr: 'pwd',
      },
      { ...options, header: { typ: 'JWT', ...options.header } },
    );
  }

  /**
   * A Keycloak back-channel logout token for a web client (OpenID Connect
   * Back-Channel Logout 1.0): header typ logout+jwt, the logout event, no
   * nonce (task 14).
   */
  logoutToken(options: TokenOptions = {}): Promise<string> {
    return this.sign(
      {
        iat: TEST_NOW_SECONDS - 5,
        exp: TEST_NOW_SECONDS + 115,
        jti: '00000000-0000-4000-8000-000000000003',
        iss: TEST_ISSUER,
        aud: 'ivu-staff',
        sub: '00000000-0000-4000-8000-00000000a001',
        typ: 'Logout',
        sid: 'fake-session-1',
        events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
      },
      { ...options, header: { typ: 'logout+jwt', ...options.header } },
    );
  }

  private async sign(defaults: JWTPayload, options: TokenOptions): Promise<string> {
    const payload: Record<string, unknown> = { ...defaults, ...options.claims };
    for (const name of options.omit ?? []) delete payload[name];
    const alg = options.alg ?? 'RS256';
    return new SignJWT(payload)
      .setProtectedHeader({ alg, typ: 'at+jwt', kid: TEST_KID, ...options.header })
      .sign(options.key ?? this.privateKey);
  }
}
