// Keycloak accounts of the demo people, through the local admin API. Two
// kinds: people the seed registers itself (operators, HQ bootstrap holders,
// applicants), whose user it creates; and staff the API provisions, whose
// user the worker's provisioning job creates (found by `ivu_person_id`).
// After a grant, the worker's MFA enrolment job adds the login-policy roles,
// removes every second factor and emails an enrolment link; the seed waits
// for that email and only then gives the person their demo factor.
import { adminCall, findUser } from '../keycloak-admin.js';
import { otpCredential, webauthnCredential } from './factors.js';
import { DEMO_PASSWORD } from './people.js';

const POLL_MS = 1000;

/**
 * Polls until `probe` returns a value, or fails after the timeout.
 * @template T
 * @param {string} what What is awaited (for the error).
 * @param {() => Promise<T | undefined>} probe The check.
 * @param {number} [timeoutMs] How long to wait.
 * @returns {Promise<T>} The value.
 */
export async function waitFor(what, probe, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`local-demo: timed out waiting for ${what}`);
}

/**
 * The person's Keycloak user, created with a verified email and the demo
 * password when missing.
 * @param {import('../keycloak-admin.js').AdminSession} admin The admin session.
 * @param {import('./people.js').DemoPerson} person The demo person.
 * @returns {Promise<any>} The user representation.
 */
export async function ensureOwnUser(admin, person) {
  const existing = await findUser(admin, person.email);
  if (existing) return existing;
  await adminCall(admin, 'POST', '/users', {
    username: person.email,
    email: person.email,
    emailVerified: true,
    enabled: true,
    firstName: person.givenName,
    lastName: person.familyName,
    credentials: [{ type: 'password', value: DEMO_PASSWORD, temporary: false }],
  });
  return findUser(admin, person.email);
}

/**
 * The user the provisioning job created for this IVU person (by the
 * `ivu_person_id` attribute, as the job finds it), waiting for the job.
 * @param {import('../keycloak-admin.js').AdminSession} admin The admin session.
 * @param {string} personId The IVU person id.
 * @returns {Promise<any>} The user representation.
 */
export function provisionedUser(admin, personId) {
  return waitFor(`the Keycloak user of person ${personId}`, async () => {
    const users = await adminCall(
      admin,
      'GET',
      `/users?briefRepresentation=false&q=${encodeURIComponent(`ivu_person_id:${personId}`)}`,
    );
    return users[0];
  });
}

/**
 * Makes a provisioned user usable locally: verified email, no pending
 * actions, the demo password (instead of the emailed setup link).
 * @param {import('../keycloak-admin.js').AdminSession} admin The admin session.
 * @param {any} user The user representation.
 * @returns {Promise<void>}
 */
export async function preparePassword(admin, user) {
  const types = (await adminCall(admin, 'GET', `/users/${user.id}/credentials`)).map((c) => c.type);
  if (user.emailVerified && types.includes('password')) return;
  await adminCall(admin, 'PUT', `/users/${user.id}`, {
    ...user,
    emailVerified: true,
    requiredActions: [],
    credentials: [{ type: 'password', value: DEMO_PASSWORD, temporary: false }],
  });
}

/**
 * Gives the person their demo second factor once the worker's enrolment job
 * is done (its login-policy role is set and its link was sent), so
 * the job's clean-up never removes it. Nothing happens when the factor is
 * already there (a re-run).
 * @param {import('../keycloak-admin.js').AdminSession} admin The admin session.
 * @param {import('./people.js').DemoPerson} person The demo person.
 * @returns {Promise<void>}
 */
export async function ensureFactor(admin, person) {
  if (person.factor === 'none') return;
  const user = await findUser(admin, person.email);
  const type = person.factor === 'key' ? 'webauthn' : 'otp';
  const has = async () =>
    (await adminCall(admin, 'GET', `/users/${user.id}/credentials`)).some((c) => c.type === type);
  const hadFactor = await has();
  if (!hadFactor) {
    const role = person.factor === 'key' ? 'ivu-mfa-phishing-resistant' : 'ivu-mfa-required';
    await waitFor(`the login-policy role of ${person.email}`, async () => {
      const roles = await adminCall(admin, 'GET', `/users/${user.id}/role-mappings/realm`);
      return roles.some((r) => r.name === role);
    });
    await waitFor(`the enrolment link of ${person.email}`, () => enrolmentLinkSent(admin, user.id));
  }
  // After the last emailed link: a setup link sent after an earlier update
  // can leave the email unverified with a pending action, so both are set
  // again here, with the factor when it is missing.
  const fresh = await findUser(admin, person.email);
  if (hadFactor && fresh.emailVerified && (fresh.requiredActions ?? []).length === 0) return;
  const credential =
    person.factor === 'key' ? webauthnCredential(person.email) : otpCredential(person.email);
  await adminCall(admin, 'PUT', `/users/${user.id}`, {
    ...fresh,
    emailVerified: true,
    requiredActions: [],
    ...(hadFactor ? {} : { credentials: [credential] }),
  });
}

/**
 * True when the enrolment job has finished for the user: Keycloak's admin
 * events show its link email sent after its last "end all sessions" (the
 * job ends sessions before it sends the link; the provisioning job's setup
 * email comes without ending sessions).
 * @param {import('../keycloak-admin.js').AdminSession} admin The admin session.
 * @param {string} userId The Keycloak user id.
 * @returns {Promise<boolean>} Whether the job is done.
 */
async function enrolmentLinkSent(admin, userId) {
  const events = await adminCall(
    admin,
    'GET',
    `/admin-events?resourcePath=${encodeURIComponent(`users/${userId}/*`)}&max=200`,
  );
  const times = (/** @type {string} */ suffix) =>
    events
      .filter((/** @type {any} */ e) => (e.resourcePath ?? '').endsWith(suffix))
      .map((e) => e.time);
  const logouts = times('/logout');
  const emails = times('/execute-actions-email');
  return logouts.length > 0 && emails.length > 0 && Math.max(...emails) > Math.max(...logouts);
}
