import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

// A fake of Keycloak's client-credentials sign-in for the OpenFGA tests
// (Milestone 1 task 5; threat model FGA-1): the discovery document, the
// public keys and a token endpoint, with a key pair made at test time. It
// stands in for Keycloak (an outside provider) because the Keycloak image
// takes minutes to start; the realm file's OpenFGA clients are checked by
// realm-clients.spec.ts. Tokens look like Keycloak's service-account
// tokens: `azp` and `client_id` name the client, `aud` is the requested
// audience. They use the real clock, because the OpenFGA container checks
// `exp` against its own.
//
// It listens on every interface (a random port, for the test run only),
// because on Linux the container reaches the host through the Docker
// bridge gateway, not the loopback address (as the SMTP sink of
// keycloak-identity-admin.live.int.spec.ts does). Only test secrets pass
// through it.

const KID = 'test-openfga-issuer-1';
/** As the realm's OpenFGA clients (`access.token.lifespan`). */
const TOKEN_LIFESPAN_SECONDS = 1800;

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** A running fake issuer. */
export class FakeOidcIssuer {
  private constructor(
    private readonly server: Server,
    private readonly privateKey: CryptoKey,
    private readonly publicJwk: JWK,
    /** client id -> secret */
    private readonly clients: ReadonlyMap<string, string>,
    /** The issuer as containers reach it (and the `iss` of every token). */
    readonly issuer: string,
    /** The token endpoint as the test process reaches it. */
    readonly tokenUrl: string,
  ) {}

  /** Starts the issuer for these clients (id and secret). */
  static async start(clients: ReadonlyMap<string, string>): Promise<FakeOidcIssuer> {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const publicJwk = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
    // The handler needs the issuer, which needs the server's port.
    const started: { issuer?: FakeOidcIssuer } = {};
    const server = createServer((request, response) => {
      void started.issuer!.handle(request, response).catch(() => send(response, 500, {}));
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const port = (server.address() as AddressInfo).port;
    started.issuer = new FakeOidcIssuer(
      server,
      privateKey,
      publicJwk,
      clients,
      `http://host.docker.internal:${port}`,
      `http://127.0.0.1:${port}/token`,
    );
    return started.issuer;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? '';
    if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
      send(response, 200, {
        issuer: this.issuer,
        jwks_uri: `${this.issuer}/jwks`,
        token_endpoint: `${this.issuer}/token`,
        id_token_signing_alg_values_supported: ['RS256'],
      });
      return;
    }
    if (request.method === 'GET' && path === '/jwks') {
      send(response, 200, { keys: [this.publicJwk] });
      return;
    }
    if (request.method === 'POST' && path === '/token') {
      const form = new URLSearchParams(await readBody(request));
      const clientId = form.get('client_id') ?? '';
      if (
        form.get('grant_type') !== 'client_credentials' ||
        !this.clients.has(clientId) ||
        this.clients.get(clientId) !== form.get('client_secret')
      ) {
        send(response, 401, { error: 'invalid_client' });
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const accessToken = await new SignJWT({ azp: clientId, client_id: clientId })
        .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'at+jwt' })
        .setIssuer(this.issuer)
        .setSubject(`service-account-${clientId}`)
        .setAudience(form.get('audience') ?? 'openfga')
        .setIssuedAt(now)
        .setExpirationTime(now + TOKEN_LIFESPAN_SECONDS)
        .sign(this.privateKey);
      send(response, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: TOKEN_LIFESPAN_SECONDS,
      });
      return;
    }
    send(response, 404, {});
  }
}
