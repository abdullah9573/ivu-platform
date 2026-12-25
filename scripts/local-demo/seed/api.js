// The demo seed's HTTP client of the local API: each call is made as one
// demo person with a real Keycloak token (login.js), exactly as the web app
// would. Tokens are kept in memory for a short while only, so step-up routes
// (a sign-in in the last 300 s) always see a recent sign-in.
import { randomUUID } from 'node:crypto';
import { signIn } from './login.js';
import { DEMO_PASSWORD } from './people.js';

const TOKEN_REUSE_MS = 150_000;

/** An answer of the API. */
export class ApiError extends Error {
  /**
   * @param {string} message What failed.
   * @param {number} status HTTP status.
   * @param {any} body The parsed body.
   */
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** Calls the API as demo people. */
export class DemoApi {
  /**
   * @param {{ apiUrl: string, issuer: string, webBaseUrl: string }} config Local URLs.
   */
  constructor(config) {
    this.config = config;
    /** @type {Map<string, { token: string, at: number }>} */
    this.tokens = new Map();
  }

  /**
   * A token of the person on the client, signing in again when the held one is old.
   * @param {import('./people.js').DemoPerson} person The person.
   * @param {'staff' | 'applicant'} kind The client.
   * @returns {Promise<string>} The access token.
   */
  async token(person, kind) {
    const key = `${kind}:${person.email}`;
    const held = this.tokens.get(key);
    if (held && Date.now() - held.at < TOKEN_REUSE_MS) return held.token;
    const token = await signIn(this.config, kind, person.email, DEMO_PASSWORD);
    this.tokens.set(key, { token, at: Date.now() });
    return token;
  }

  /** Forgets every held token (after grants move the token cut-off). */
  forgetTokens() {
    this.tokens.clear();
  }

  /**
   * One call. Throws ApiError unless the status is one of `expect`.
   * @param {import('./people.js').DemoPerson} person Who calls.
   * @param {string} method HTTP method.
   * @param {string} path Path, starting with /v1.
   * @param {{ body?: unknown, kind?: 'staff' | 'applicant', expect?: number[], key?: string }} [options]
   * @returns {Promise<{ status: number, body: any }>} The answer.
   */
  async call(person, method, path, options = {}) {
    const kind = options.kind ?? (person.factor === 'none' ? 'applicant' : 'staff');
    const token = await this.token(person, kind);
    const writes = method !== 'GET';
    const response = await fetch(`${this.config.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(writes ? { 'idempotency-key': options.key ?? `demo-${randomUUID()}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    const body = text === '' ? undefined : JSON.parse(text);
    const expected = options.expect ?? [200, 201, 202, 204];
    if (!expected.includes(response.status)) {
      if (process.env.DEMO_DEBUG) {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
        console.error(
          'debug',
          person.email,
          kind,
          claims.acr,
          claims.amr,
          claims.azp,
          claims.auth_time,
          Math.floor(Date.now() / 1000),
        );
      }
      throw new ApiError(
        `${method} ${path} as ${person.email}: HTTP ${response.status} ${text.slice(0, 400)}`,
        response.status,
        body,
      );
    }
    return { status: response.status, body };
  }

  /**
   * GET returning the body.
   * @param {import('./people.js').DemoPerson} person Who calls.
   * @param {string} path The path.
   * @param {'staff' | 'applicant'} [kind] The client.
   * @returns {Promise<any>} The body.
   */
  async get(person, path, kind) {
    return (await this.call(person, 'GET', path, { kind })).body;
  }

  /**
   * POST returning the body.
   * @param {import('./people.js').DemoPerson} person Who calls.
   * @param {string} path The path.
   * @param {unknown} [body] The JSON body.
   * @returns {Promise<any>} The body.
   */
  async post(person, path, body) {
    return (await this.call(person, 'POST', path, { body })).body;
  }
}
