import * as z from 'zod';

// Zod pieces shared by the settings schemas of the API, the worker and the
// command-line tools (config.ts, authz-configs.ts, tool-configs.ts).

/** The process mode; there is no default, so a forgotten setting stops startup. */
export const nodeEnv = z.enum(['development', 'test', 'production']);

/** A comma-separated list: items are trimmed, empty items are refused. */
export function csvList<T extends z.ZodType<string, string>>(item: T) {
  return z
    .string()
    .transform((value) => value.split(',').map((part) => part.trim()))
    .pipe(z.array(item).min(1));
}

/** An OpenFGA store or model id (a ULID, upper case). */
export const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** An unset optional setting may also be written as `NAME=` (empty). */
export function optionalSetting<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

/** `true` or `false`, exactly. */
export const booleanFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

/** An http or https URL. */
export function httpUrl() {
  return z.url({ protocol: /^https?$/ });
}

/** A host name or an IPv4 or IPv6 address. */
export function hostSetting() {
  return z.union([z.ipv4(), z.ipv6(), z.hostname()]);
}

/** A TCP port. */
export function portSetting() {
  return z.coerce.number().int().min(1).max(65535);
}

/**
 * The token endpoint of the OpenFGA callers' client credentials (Milestone 1
 * task 5): a full URL with a path, because the OpenFGA SDK appends
 * `/oauth/token` to a URL without one.
 */
export const openFgaTokenUrl = httpUrl()
  .refine((value) => !/^\/*$/.test(new URL(value).pathname), 'must include the token path')
  .default('http://localhost:8180/realms/ivu/protocol/openid-connect/token');

/** A Keycloak client ID, as OpenFGA's access control names the caller (FGA-1). */
export const openFgaClientId = z.string().regex(/^[a-z][a-z0-9-]{2,63}$/);

/** A login role's PostgreSQL URL that must log in as `role` (database design D17). */
export function databaseUrlFor(role: string) {
  return z
    .url({ protocol: /^postgres(?:ql)?$/ })
    .refine((value) => URL.parse(value)?.username === role, {
      message: `must log in as ${role}`,
    });
}
