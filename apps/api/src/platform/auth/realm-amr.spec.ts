import { readFileSync } from 'node:fs';

// The `amr` references of the realm (decision log 2026-12-25, local demo
// stack): Keycloak keeps a method in `amr` only while its execution time plus
// `default.reference.maxAge` (default 0 s) is not past, so without a max age
// a token issued one second after the factor ran, or any refreshed token,
// loses `otp`/`hwk` and the API sees a staff sign-in as password-only
// (authenticationLevelOf). The max age equals the SSO session length: never
// longer, so `amr` never outlives the session; freshness for step-up comes
// from `auth_time`, and the second-factor level of acr has `loa-max-age` 0.

interface AuthenticatorConfig {
  readonly alias: string;
  readonly config: Record<string, string>;
}

const realm = JSON.parse(
  readFileSync(new URL('../../../../../docker/keycloak/realm-ivu.json', import.meta.url), 'utf8'),
) as { ssoSessionMaxLifespan: number; authenticatorConfig: AuthenticatorConfig[] };

const amrConfigs = realm.authenticatorConfig.filter(
  (entry) => entry.config['default.reference.value'] !== undefined,
);

describe('realm amr references', () => {
  it('covers the three methods the API reads', () => {
    const values = new Set(amrConfigs.map((entry) => entry.config['default.reference.value']));
    expect([...values].sort()).toEqual(['hwk', 'otp', 'pwd']);
  });

  it.each(amrConfigs.map((entry) => [entry.alias, entry] as const))(
    '%s keeps its method for the SSO session length exactly',
    (_alias, entry) => {
      expect(entry.config['default.reference.maxAge']).toBe(String(realm.ssoSessionMaxLifespan));
    },
  );
});
