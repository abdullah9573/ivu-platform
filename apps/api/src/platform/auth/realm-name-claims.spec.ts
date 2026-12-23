import { readFileSync } from 'node:fs';

// The name claims of the applicant client (Milestone 1 task 37b (f),
// Decisions 49): the first sign-in creates the person from the names typed
// on the Keycloak sign-up form, so only the applicant client maps them, and
// only into the access token the API reads (no ID token, no userinfo). No
// other IVU client carries a person's name.

interface RealmMapper {
  readonly name: string;
  readonly protocolMapper: string;
  readonly config: Record<string, string>;
}

interface RealmClient {
  readonly clientId: string;
  readonly defaultClientScopes?: readonly string[];
  readonly optionalClientScopes?: readonly string[];
  readonly protocolMappers?: readonly RealmMapper[];
}

const realm = JSON.parse(
  readFileSync(new URL('../../../../../docker/keycloak/realm-ivu.json', import.meta.url), 'utf8'),
) as { clients: RealmClient[] };

const NAME_CLAIMS = ['given_name', 'family_name', 'name'];
const NAME_ATTRIBUTES = ['firstName', 'lastName'];

/** Every mapper that puts a name into a token: by claim, by source attribute or full name. */
function nameMappers(client: RealmClient): RealmMapper[] {
  return (client.protocolMappers ?? []).filter(
    (mapper) =>
      mapper.protocolMapper === 'oidc-full-name-mapper' ||
      NAME_CLAIMS.includes(mapper.config['claim.name'] ?? '') ||
      NAME_ATTRIBUTES.includes(mapper.config['user.attribute'] ?? ''),
  );
}

/** The client's default and optional scopes: either could add the `profile` claims. */
const scopes = (client: RealmClient) => [
  ...(client.defaultClientScopes ?? []),
  ...(client.optionalClientScopes ?? []),
];

describe('name claims in the realm (task 37b (f))', () => {
  it('maps the sign-up form names into the applicant access token only', () => {
    const applicant = realm.clients.find((client) => client.clientId === 'ivu-applicant');

    expect(applicant).toBeDefined();
    expect(
      nameMappers(applicant!).map((mapper) => ({
        mapper: mapper.protocolMapper,
        attribute: mapper.config['user.attribute'],
        claim: mapper.config['claim.name'],
        access: mapper.config['access.token.claim'],
        id: mapper.config['id.token.claim'],
        userinfo: mapper.config['userinfo.token.claim'],
      })),
    ).toEqual([
      {
        mapper: 'oidc-usermodel-attribute-mapper',
        attribute: 'firstName',
        claim: 'given_name',
        access: 'true',
        id: 'false',
        userinfo: 'false',
      },
      {
        mapper: 'oidc-usermodel-attribute-mapper',
        attribute: 'lastName',
        claim: 'family_name',
        access: 'true',
        id: 'false',
        userinfo: 'false',
      },
    ]);
    // Not through the broad `profile` scope, default or optional, which would add more claims.
    expect(scopes(applicant!)).not.toContain('profile');
  });

  it("gives no other IVU client a name claim (Keycloak's own consoles keep their defaults)", () => {
    const others = realm.clients.filter(
      (c) => c.clientId.startsWith('ivu-') && c.clientId !== 'ivu-applicant',
    );
    expect(others.map((c) => c.clientId)).toContain('ivu-staff');
    for (const client of others) {
      expect(nameMappers(client)).toEqual([]);
      expect(scopes(client)).not.toContain('profile');
    }
  });
});
