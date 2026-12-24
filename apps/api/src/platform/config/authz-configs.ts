import * as z from 'zod';
import { parseWith, requireHttpsUrls } from './config-error.js';
import {
  httpUrl,
  nodeEnv,
  openFgaClientId,
  openFgaTokenUrl,
  optionalSetting,
  ulid,
} from './setting-types.js';

// The OpenFGA tuple sync (worker) and the model deployment (CI) have their
// own clients, never held by the API (threat model FGA-1); OpenFGA's
// access control lets the API's client only read (Milestone 1 task 5).

/** Timeout of the tools' OpenFGA calls. */
const toolTimeoutMs = z.coerce.number().int().min(100).max(60_000).default(10_000);

const openFgaTargetSchema = z.object({
  NODE_ENV: nodeEnv,
  OPENFGA_API_URL: httpUrl().default('http://localhost:8090'),
  OPENFGA_STORE_ID: ulid,
  OPENFGA_TIMEOUT_MS: toolTimeoutMs,
  OPENFGA_TOKEN_URL: openFgaTokenUrl,
  OPENFGA_TOKEN_AUDIENCE: z.string().min(1).default('openfga'),
});

/**
 * Refuses OpenFGA URLs over plain http in production: the client secret and
 * the bearer tokens must not travel in clear text.
 */
export function requireHttpsInProduction<
  T extends { NODE_ENV: string; OPENFGA_API_URL: string; OPENFGA_TOKEN_URL: string },
>(config: T): T {
  return requireHttpsUrls(config, ['OPENFGA_API_URL', 'OPENFGA_TOKEN_URL']);
}

/** Settings of the OpenFGA tuple sync outside the worker process (tools, tests). */
export const authzSyncConfigSchema = openFgaTargetSchema.extend({
  OPENFGA_AUTHORIZATION_MODEL_ID: ulid,
  OPENFGA_SYNC_CLIENT_ID: openFgaClientId.default('ivu-openfga-sync'),
  OPENFGA_SYNC_CLIENT_SECRET: z.string().min(16),
});

/** Validated tuple-sync settings. */
export type AuthzSyncConfig = Readonly<z.infer<typeof authzSyncConfigSchema>>;

/** The sync worker's OpenFGA settings; the message never holds the key. */
export function parseAuthzSyncConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzSyncConfig {
  return Object.freeze(requireHttpsInProduction(parseWith(authzSyncConfigSchema, env)));
}

/** Settings of the model deployment command (CI only, FGA-2). */
export const authzDeployConfigSchema = openFgaTargetSchema.extend({
  // The deploy client (OpenFGA role `model_writer`, Milestone 1 task 5).
  OPENFGA_DEPLOY_CLIENT_ID: openFgaClientId.default('ivu-openfga-deploy'),
  OPENFGA_DEPLOY_CLIENT_SECRET: z.string().min(16),
});

/** Validated model-deployment settings. */
export type AuthzDeployConfig = Readonly<z.infer<typeof authzDeployConfigSchema>>;

/** The model deployment's settings (run by CI only, FGA-2). */
export function parseAuthzDeployConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzDeployConfig {
  return Object.freeze(requireHttpsInProduction(parseWith(authzDeployConfigSchema, env)));
}

/**
 * Settings of the access-control bootstrap (`authz:bootstrap`, Milestone 1
 * task 5, FGA-1): run by an operator against the bootstrap server (the
 * OpenFGA datastore served with access control off), signed in as the
 * deploy client. Unset store and model ids are created and printed.
 */
export const authzBootstrapConfigSchema = z.object({
  NODE_ENV: nodeEnv,
  // The bootstrap server, never the normal one (access control is off there).
  OPENFGA_BOOTSTRAP_API_URL: httpUrl().default('http://localhost:8092'),
  OPENFGA_TIMEOUT_MS: toolTimeoutMs,
  OPENFGA_TOKEN_URL: openFgaTokenUrl,
  OPENFGA_TOKEN_AUDIENCE: z.string().min(1).default('openfga'),
  OPENFGA_DEPLOY_CLIENT_ID: openFgaClientId.default('ivu-openfga-deploy'),
  OPENFGA_DEPLOY_CLIENT_SECRET: z.string().min(16),
  OPENFGA_ACCESS_CONTROL_STORE_ID: optionalSetting(ulid),
  OPENFGA_ACCESS_CONTROL_MODEL_ID: optionalSetting(ulid),
  OPENFGA_STORE_ID: optionalSetting(ulid),
  // The clients to grant: their roles are fixed by accessControlGrants().
  OPENFGA_API_CLIENT_ID: openFgaClientId.default('ivu-openfga-api'),
  OPENFGA_SYNC_CLIENT_ID: openFgaClientId.default('ivu-openfga-sync'),
});

/** Validated access-control bootstrap settings. */
export type AuthzBootstrapConfig = Readonly<z.infer<typeof authzBootstrapConfigSchema>>;

/** The access-control bootstrap's settings; the message never holds the secret. */
export function parseAuthzBootstrapConfig(
  env: Readonly<Record<string, string | undefined>>,
): AuthzBootstrapConfig {
  const config = parseWith(authzBootstrapConfigSchema, env);
  return Object.freeze(
    requireHttpsUrls(config, ['OPENFGA_BOOTSTRAP_API_URL', 'OPENFGA_TOKEN_URL']),
  );
}
