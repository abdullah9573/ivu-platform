// Headless sign-in of a demo person through the local Keycloak, the same
// way the web app signs in: authorization code with PKCE (S256) on the
// public clients ivu-staff and ivu-applicant, then the password page and,
// where the realm asks, the one-time code or the security key page. The
// realm refuses the password grant for every client, so this is the only
// way to get real person tokens. Local demo only.
import { createHash } from 'node:crypto';
import { randomToken, totpCode, webauthnAssertion } from './factors.js';

/** @typedef {'staff' | 'applicant'} ClientKind */

/** The last 30-second period whose code each person used: Keycloak refuses a code twice. */
const usedPeriods = new Map();

/**
 * A one-time code not used before, waiting for the next period when needed.
 * @param {string} email The person.
 * @returns {Promise<string>} The code.
 */
async function freshCode(email) {
  let period = Math.floor(Date.now() / 30_000);
  if (usedPeriods.get(email) === period) {
    await new Promise((resolve) => setTimeout(resolve, (period + 1) * 30_000 - Date.now() + 500));
    period = Math.floor(Date.now() / 30_000);
  }
  usedPeriods.set(email, period);
  return totpCode(email);
}

/** A tiny cookie jar for one sign-in. */
class Jar {
  constructor() {
    /** @type {Map<string, string>} */
    this.cookies = new Map();
  }

  /** @param {Response} response */
  store(response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1));
    }
  }

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

/**
 * Decodes the HTML entities Keycloak's templates use in attribute values.
 * @param {string} value Attribute text.
 * @returns {string} The plain value.
 */
function unescapeHtml(value) {
  return value.replaceAll('&amp;', '&').replaceAll('&#61;', '=').replaceAll('&quot;', '"');
}

/**
 * The action URL of the form with this id on a Keycloak page.
 * @param {string} html The page.
 * @param {string} id The form id.
 * @returns {string | undefined} The URL.
 */
function formAction(html, id) {
  // String search, not a regular expression built from the id.
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return undefined;
  const start = html.lastIndexOf('<form', at);
  const end = html.indexOf('>', at);
  if (start < 0 || end < 0) return undefined;
  const action = /action="([^"]+)"/.exec(html.slice(start, end + 1));
  return action ? unescapeHtml(action[1]) : undefined;
}

/**
 * Sends one request in the sign-in, never following redirects.
 * @param {Jar} jar The cookies.
 * @param {string} url The URL.
 * @param {Record<string, string>} [form] A form body (POST) or none (GET).
 * @returns {Promise<{ status: number, location: string | null, html: string }>} The answer.
 */
async function step(jar, url, form) {
  const response = await fetch(url, {
    method: form ? 'POST' : 'GET',
    redirect: 'manual',
    headers: {
      cookie: jar.header(),
      ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: form ? new URLSearchParams(form) : undefined,
  });
  jar.store(response);
  return {
    status: response.status,
    location: response.headers.get('location'),
    html: await response.text(),
  };
}

/**
 * Answers the page Keycloak shows after the password: a one-time code, a
 * security key, or nothing more (a redirect with the code).
 * @param {Jar} jar The cookies.
 * @param {{ status: number, location: string | null, html: string }} page The current answer.
 * @param {string} email The person.
 * @param {string} origin The Keycloak origin.
 * @returns {Promise<{ status: number, location: string | null, html: string }>} The next answer.
 */
async function secondFactor(jar, page, email, origin) {
  const otpAction = formAction(page.html, 'kc-otp-login-form');
  if (otpAction) return step(jar, otpAction, { otp: await freshCode(email), login: 'Sign in' });
  const keyAction = formAction(page.html, 'webauth');
  if (keyAction) {
    const challenge = /challenge\s*:\s*["']([^"']+)["']/.exec(page.html)?.[1];
    const rpId = /rpId\s*:\s*["']([^"']*)["']/.exec(page.html)?.[1] || new URL(origin).hostname;
    if (!challenge) throw new Error('security key page without a challenge');
    return step(jar, keyAction, webauthnAssertion(email, { challenge, rpId, origin }));
  }
  return page;
}

/**
 * Signs a demo person in and returns their access token.
 * @param {{ issuer: string, webBaseUrl: string }} config The local issuer and web origin.
 * @param {ClientKind} kind Which client (staff tokens carry acr mfa).
 * @param {string} email The username.
 * @param {string} password The local demo password.
 * @returns {Promise<string>} The access token.
 */
export async function signIn(config, kind, email, password) {
  const jar = new Jar();
  const clientId = kind === 'staff' ? 'ivu-staff' : 'ivu-applicant';
  const redirectUri = `${config.webBaseUrl}/${kind}/auth/callback`;
  const verifier = randomToken();
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'openid',
    state: randomToken(),
    nonce: randomToken(),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'login',
  });
  const origin = new URL(config.issuer).origin;
  let page = await step(jar, `${config.issuer}/protocol/openid-connect/auth?${query}`);
  const loginAction = formAction(page.html, 'kc-form-login');
  if (!loginAction) throw new Error(`no sign-in form for ${email} (HTTP ${page.status})`);
  page = await step(jar, loginAction, { username: email, password, credentialId: '' });
  page = await secondFactor(jar, page, email, origin);
  const code = page.location ? new URL(page.location).searchParams.get('code') : null;
  if (!code) {
    const message = /<span[^>]*kc-feedback-text[^>]*>([^<]*)</.exec(page.html)?.[1]?.trim();
    throw new Error(`sign-in of ${email} failed: ${message ?? `HTTP ${page.status}`}`);
  }
  const token = await fetch(`${config.issuer}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  if (!token.ok) throw new Error(`token exchange for ${email} failed (${token.status})`);
  return /** @type {{ access_token: string }} */ ((await token.json()).access_token);
}
