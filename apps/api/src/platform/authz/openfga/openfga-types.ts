import type { TupleKey, WriteAuthorizationModelRequest } from '@openfga/sdk';
import { FGA_RELATIONS, FGA_TYPES, type CheckObjectType } from '../model/authorization-model.js';
import type { FgaTuple } from '../tuples/tuples.js';

// The settings, questions, answers and errors of the OpenFGA clients
// (Milestone 0 task 13; FGA-1, FGA-2, FGA-4, FGA-6), split from
// openfga-clients.ts, which holds the only code that calls OpenFGA;
// openfga-clients.ts and its callers import them from here.

/**
 * One OpenFGA caller's OAuth 2.0 client credentials (Keycloak service
 * client). OpenFGA identifies the caller by the token's `azp` claim.
 */
export interface OpenFgaCredentials {
  /** The token endpoint (Keycloak: <realm issuer>/protocol/openid-connect/token). */
  readonly tokenUrl: string;
  /** The audience OpenFGA requires (OPENFGA_AUTHN_OIDC_AUDIENCE). */
  readonly audience: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Where OpenFGA is and which store and model to use. */
export interface OpenFgaSettings {
  readonly apiUrl: string;
  readonly storeId: string;
  /** The reviewed model's id, pinned by configuration (FGA-2). */
  readonly authorizationModelId: string;
  /** This process's own client credentials (API, sync worker or deploy). */
  readonly credentials: OpenFgaCredentials;
  /** Time limit of one call; a slower answer counts as a failure (FGA-6). */
  readonly timeoutMs: number;
}

/** The OpenFGA server's ListObjects cap (docker/openfga/compose.yaml; FGA-6). */
export const LIST_OBJECTS_SERVER_CAP = 500;

/** OpenFGA did not answer in time or failed: the caller must deny (fail closed). */
export class AuthorizationUnavailableError extends Error {
  override readonly name = 'AuthorizationUnavailableError';
}

/** The pinned model is not the reviewed model (FGA-2). */
export class UnreviewedModelError extends Error {
  override readonly name = 'UnreviewedModelError';
}

/**
 * OpenFGA let this process call a method it must never have, so the
 * server's per-method limits are off or wrong (FGA-1): the process stops.
 */
export class MethodLimitsMissingError extends Error {
  override readonly name = 'MethodLimitsMissingError';
}

/** One permission question, entirely from server-side values (FGA-4). */
export interface PermissionQuery {
  readonly personId: string;
  /** The route's declared permission code. */
  readonly permission: string;
  readonly object: { readonly type: CheckObjectType; readonly id: string };
  /** Grant ids from the caller's server-loaded context. */
  readonly liveGrantIds: readonly string[];
  /** The server's clock. */
  readonly now: Date;
}

/** A ListObjects question: which objects of a type the person may act on. */
export interface ListQuery {
  readonly personId: string;
  readonly permission: string;
  readonly type: CheckObjectType;
  readonly liveGrantIds: readonly string[];
  readonly now: Date;
}

/** ListObjects answer; `truncated` when the result cap was reached (FGA-6). */
export interface ListResult {
  readonly ids: readonly string[];
  readonly truncated: boolean;
}

/** What the policy guard needs from OpenFGA. */
export interface AuthorizationChecker {
  /** True only on an explicit allow; throws AuthorizationUnavailableError otherwise. */
  check(query: PermissionQuery): Promise<boolean>;
  listObjects(query: ListQuery): Promise<ListResult>;
}

/** The query context: the request-side condition parameters, never from the client. */
export function queryContext(input: {
  readonly permission: string;
  readonly liveGrantIds: readonly string[];
  readonly now: Date;
}): Record<string, unknown> {
  return {
    current_time: input.now.toISOString(),
    permission: input.permission,
    live_grant_ids: [...input.liveGrantIds],
  };
}

/** Result of a model deployment. */
export interface DeployedModel {
  readonly storeId: string;
  readonly authorizationModelId: string;
  readonly digest: string;
}

/** The bootstrap was not allowed to create a store whose id is missing. */
export class MissingStoreError extends Error {
  override readonly name = 'MissingStoreError';
}

/** What the access-control bootstrap found, created and changed. */
export interface AccessControlBootstrapResult {
  /** OPENFGA_ACCESS_CONTROL_STORE_ID for the OpenFGA server. */
  readonly accessControlStoreId: string;
  /** OPENFGA_ACCESS_CONTROL_MODEL_ID for the OpenFGA server. */
  readonly accessControlModelId: string;
  /** OPENFGA_STORE_ID: the IVU store the grants are for. */
  readonly storeId: string;
  /** Ids this run created (the operator copies them into the settings). */
  readonly created: readonly ('accessControlStore' | 'accessControlModel' | 'store')[];
  /** Access-control tuples written and deleted. */
  readonly written: number;
  readonly deleted: number;
}

/** A tuple key from OpenFGA as the sync's tuple. */
export function fromKey(key: TupleKey): FgaTuple {
  return {
    user: key.user,
    relation: key.relation,
    object: key.object,
    ...(key.condition === undefined || key.condition === null
      ? {}
      : {
          condition: {
            name: key.condition.name,
            context: (key.condition.context ?? {}) as Record<string, unknown>,
          },
        }),
  };
}

/** The sync's tuple as an OpenFGA tuple key. */
export function toKey(tuple: FgaTuple): TupleKey {
  return {
    user: tuple.user,
    relation: tuple.relation,
    object: tuple.object,
    ...(tuple.condition === undefined
      ? {}
      : { condition: { name: tuple.condition.name, context: { ...tuple.condition.context } } }),
  };
}

/**
 * A tuple the sync never produces (the nil UUID is never a core id), for
 * the Write probe. The probe deletes it with "missing is an error", so a
 * server that wrongly allows the call answers 400 and changes nothing.
 */
export const PROBE_TUPLE = {
  user: `${FGA_TYPES.person}:00000000-0000-0000-0000-000000000000`,
  relation: FGA_RELATIONS.holder,
  object: `${FGA_TYPES.grant}:00000000-0000-0000-0000-000000000000`,
} as const;

/**
 * A model OpenFGA rejects as invalid (a relation that points to a missing
 * one), for the model-write probe: OpenFGA checks access before it
 * validates the model, so a server that wrongly allows the call answers
 * 400 and stores nothing.
 */
export const PROBE_MODEL: WriteAuthorizationModelRequest = {
  schema_version: '1.1',
  type_definitions: [
    {
      type: 'ivu_method_limit_probe',
      relations: { probe: { computedUserset: { relation: 'missing' } } },
      metadata: { relations: { probe: { directly_related_user_types: [] } } },
    },
  ],
};
