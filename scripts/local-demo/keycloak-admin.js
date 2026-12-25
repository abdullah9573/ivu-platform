// Keycloak admin calls of the local demo tools: the bootstrap admin of the
// local master realm (KEYCLOAK_ADMIN_* in /.env), against the local realm
// `ivu` only. Never used outside local development.

/** @typedef {{ base: string, token: string, at: number, env: Record<string, string> }} AdminSession */

/** Admin tokens of the master realm live 60 s; sign in again after this. */
const ADMIN_TOKEN_REUSE_MS = 40_000;

/**
 * A fresh admin access token for the local bootstrap admin.
 * @param {string} base Keycloak's base URL.
 * @param {Record<string, string>} env The local /.env settings.
 * @returns {Promise<string>} The token.
 */
async function adminToken(base, env) {
  const response = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: env.KEYCLOAK_ADMIN_USERNAME,
      password: env.KEYCLOAK_ADMIN_PASSWORD,
    }),
  });
  if (!response.ok) throw new Error(`Keycloak admin sign-in failed (${response.status})`);
  return /** @type {{ access_token: string }} */ (await response.json()).access_token;
}

/**
 * Signs in as the local bootstrap admin (master realm, admin-cli).
 * @param {Record<string, string>} env The local /.env settings.
 * @returns {Promise<AdminSession>} The admin session.
 */
export async function adminSession(env) {
  const base = `http://localhost:${env.KEYCLOAK_PORT || '8180'}`;
  return { base, token: await adminToken(base, env), at: Date.now(), env };
}

/**
 * One admin REST call on the realm `ivu`.
 * @param {AdminSession} session The admin session.
 * @param {string} method HTTP method.
 * @param {string} path Path under /admin/realms/ivu.
 * @param {unknown} [body] JSON body.
 * @returns {Promise<any>} The parsed JSON answer, or undefined when empty.
 */
export async function adminCall(session, method, path, body) {
  if (Date.now() - session.at > ADMIN_TOKEN_REUSE_MS) {
    session.token = await adminToken(session.base, session.env);
    session.at = Date.now();
  }
  const response = await fetch(`${session.base}/admin/realms/ivu${path}`, {
    method,
    headers: {
      authorization: `Bearer ${session.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(
      `Keycloak ${method} ${path} failed (${response.status}): ${await response.text()}`,
    );
  }
  const text = await response.text();
  return text === '' ? undefined : JSON.parse(text);
}

/**
 * The user with exactly this username, or undefined.
 * @param {AdminSession} session The admin session.
 * @param {string} username The username (the email for demo people).
 * @returns {Promise<any>} The user representation.
 */
export async function findUser(session, username) {
  const users = await adminCall(
    session,
    'GET',
    `/users?exact=true&briefRepresentation=false&username=${encodeURIComponent(username)}`,
  );
  return users[0];
}

/**
 * The secret of a confidential client of the realm.
 * @param {AdminSession} session The admin session.
 * @param {string} clientId The client id, for example `ivu-api-identity-admin`.
 * @returns {Promise<string>} The secret.
 */
export async function clientSecret(session, clientId) {
  const clients = await adminCall(
    session,
    'GET',
    `/clients?clientId=${encodeURIComponent(clientId)}`,
  );
  if (clients.length !== 1) throw new Error(`client ${clientId} not found`);
  const secret = await adminCall(session, 'GET', `/clients/${clients[0].id}/client-secret`);
  return secret.value;
}
