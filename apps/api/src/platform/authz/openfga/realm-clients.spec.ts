import { readFileSync } from 'node:fs';
import { parseAuthzBootstrapConfig, parseConfig } from '../../config/config.js';

// The three OpenFGA clients of the realm file (Milestone 1 task 5; threat
// model FGA-1, IDN-1): the integration tests sign in through a fake issuer
// (testing/fake-oidc-issuer.ts), so this test checks that the real realm
// gives Keycloak what OpenFGA's access control relies on.

interface RealmClient {
  readonly clientId: string;
  readonly name?: string;
  readonly description?: string;
  readonly publicClient?: boolean;
  readonly secret?: string;
  readonly standardFlowEnabled?: boolean;
  readonly implicitFlowEnabled?: boolean;
  readonly directAccessGrantsEnabled?: boolean;
  readonly serviceAccountsEnabled?: boolean;
  readonly fullScopeAllowed?: boolean;
  readonly attributes?: Record<string, string>;
  readonly defaultClientScopes?: readonly string[];
  readonly optionalClientScopes?: readonly string[];
  readonly protocolMappers?: readonly {
    readonly protocolMapper: string;
    readonly config: Record<string, string>;
  }[];
}

const realm = JSON.parse(
  readFileSync(
    new URL('../../../../../../docker/keycloak/realm-ivu.json', import.meta.url),
    'utf8',
  ),
) as { clients: RealmClient[]; users?: { serviceAccountClientId?: string }[] };

const OPENFGA_CLIENTS = {
  'ivu-openfga-api': 'OPENFGA_API_CLIENT_SECRET',
  'ivu-openfga-sync': 'OPENFGA_SYNC_CLIENT_SECRET',
  'ivu-openfga-deploy': 'OPENFGA_DEPLOY_CLIENT_SECRET',
} as const;

function client(clientId: string): RealmClient {
  const found = realm.clients.find((candidate) => candidate.clientId === clientId);
  if (found === undefined) throw new Error(`realm-ivu.json has no client ${clientId}`);
  return found;
}

describe('OpenFGA clients in the realm (FGA-1)', () => {
  it.each(Object.entries(OPENFGA_CLIENTS))(
    '%s signs in only with client credentials, its secret from the environment',
    (clientId, secretVariable) => {
      expect(client(clientId)).toMatchObject({
        publicClient: false,
        secret: `\${${secretVariable}}`,
        standardFlowEnabled: false,
        implicitFlowEnabled: false,
        directAccessGrantsEnabled: false,
        serviceAccountsEnabled: true,
        fullScopeAllowed: false,
        defaultClientScopes: ['basic'],
        optionalClientScopes: [],
      });
    },
  );

  it.each(Object.keys(OPENFGA_CLIENTS))(
    '%s gets tokens that outlive the SDK refresh margin, so each call does not sign in again',
    (clientId) => {
      // The OpenFGA SDK treats a token as expired 300-600 s before its end:
      // with the realm's 5-minute default it would fetch a new token for
      // every Check (found in the task 5 integration run).
      const lifespan = Number(client(clientId).attributes?.['access.token.lifespan']);
      expect(lifespan).toBeGreaterThanOrEqual(1200);
      expect(lifespan).toBeLessThanOrEqual(3600);
    },
  );

  it.each(Object.keys(OPENFGA_CLIENTS))(
    '%s gets only the audience openfga, so the IVU API refuses its tokens',
    (clientId) => {
      const audiences = (client(clientId).protocolMappers ?? [])
        .filter((mapper) => mapper.protocolMapper === 'oidc-audience-mapper')
        .map((mapper) => mapper.config['included.custom.audience']);

      expect(audiences).toEqual(['openfga']);
      const api = parseConfig({ NODE_ENV: 'test' });
      expect([api.AUTH_PERSON_AUDIENCE, api.AUTH_SERVICE_AUDIENCE]).not.toContain('openfga');
      expect([...api.AUTH_PERSON_CLIENT_IDS, ...api.AUTH_SERVICE_CLIENT_IDS]).not.toContain(
        clientId,
      );
    },
  );

  it('keeps every client name and description within the 255-character Keycloak column', () => {
    // A longer one stops Keycloak at the realm import (found by the task 5 spike).
    for (const entry of realm.clients) {
      expect((entry.name ?? '').length).toBeLessThanOrEqual(255);
      expect((entry.description ?? '').length).toBeLessThanOrEqual(255);
    }
  });

  it('holds no realm roles for the OpenFGA service accounts', () => {
    const accounts = (realm.users ?? []).map((user) => user.serviceAccountClientId);
    for (const clientId of Object.keys(OPENFGA_CLIENTS)) expect(accounts).not.toContain(clientId);
  });

  it('names the same clients as the default settings', () => {
    const bootstrap = parseAuthzBootstrapConfig({
      NODE_ENV: 'test',
      OPENFGA_DEPLOY_CLIENT_SECRET: 'test-only-deploy-secret-123456',
    });

    expect([
      bootstrap.OPENFGA_API_CLIENT_ID,
      bootstrap.OPENFGA_SYNC_CLIENT_ID,
      bootstrap.OPENFGA_DEPLOY_CLIENT_ID,
    ]).toEqual(Object.keys(OPENFGA_CLIENTS));
    expect(bootstrap.OPENFGA_TOKEN_AUDIENCE).toBe('openfga');
  });
});
