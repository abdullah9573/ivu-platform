// Fake client-credentials issuer of the shared local test stack (owner
// decision 2026-12-24; docker/test-shared/compose.yaml). Local tests only.
//
// The shared OpenFGA checks tokens against one fixed issuer, so the issuer
// must live as long as OpenFGA does: it runs here, in the stack, instead of
// in each test process (apps/api/src/platform/authz/testing/fake-oidc-issuer.ts,
// which the fresh-container path keeps using). It serves the same three
// things: the discovery document, the public key and a token endpoint, for
// the clients and secrets in OIDC_CLIENT_SECRETS (`id=secret,...`). The key
// pair is made at start and never leaves the process; plain Node, no
// packages. Tokens look like Keycloak's service-account tokens.
import { generateKeyPairSync, randomUUID, sign, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const ISSUER = process.env.OIDC_ISSUER ?? 'http://oidc:8080';
const PORT = 8080;
/** As the realm's OpenFGA clients (`access.token.lifespan`). */
const TOKEN_LIFESPAN_SECONDS = 1800;
const KID = `test-shared-${randomUUID()}`;

const clients = new Map(
  (process.env.OIDC_CLIENT_SECRETS ?? '')
    .split(',')
    .filter((pair) => pair.includes('='))
    .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
);
if (clients.size === 0) {
  console.error('oidc-issuer: OIDC_CLIENT_SECRETS is empty');
  process.exit(1);
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const publicJwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: KID,
  alg: 'RS256',
  use: 'sig',
};

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function sameSecret(expected, given) {
  const a = Buffer.from(expected);
  const b = Buffer.from(given ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}

function signToken(clientId, audience) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: KID, typ: 'at+jwt' };
  const claims = {
    azp: clientId,
    client_id: clientId,
    iss: ISSUER,
    sub: `service-account-${clientId}`,
    aud: audience,
    iat: now,
    exp: now + TOKEN_LIFESPAN_SECONDS,
  };
  const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
  const input = `${encode(header)}.${encode(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(request, response) {
  const path = request.url ?? '';
  if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
    send(response, 200, {
      issuer: ISSUER,
      jwks_uri: `${ISSUER}/jwks`,
      token_endpoint: `${ISSUER}/token`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
    return;
  }
  if (request.method === 'GET' && path === '/jwks') {
    send(response, 200, { keys: [publicJwk] });
    return;
  }
  if (request.method === 'POST' && path === '/token') {
    const form = new URLSearchParams(await readBody(request));
    const clientId = form.get('client_id') ?? '';
    const secret = clients.get(clientId);
    if (
      form.get('grant_type') !== 'client_credentials' ||
      secret === undefined ||
      !sameSecret(secret, form.get('client_secret'))
    ) {
      send(response, 401, { error: 'invalid_client' });
      return;
    }
    send(response, 200, {
      access_token: signToken(clientId, form.get('audience') ?? 'openfga'),
      token_type: 'Bearer',
      expires_in: TOKEN_LIFESPAN_SECONDS,
    });
    return;
  }
  send(response, 404, {});
}

createServer((request, response) => {
  handle(request, response).catch(() => send(response, 500, {}));
}).listen(PORT, '0.0.0.0');
