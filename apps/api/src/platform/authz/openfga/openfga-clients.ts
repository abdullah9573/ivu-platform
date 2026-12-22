import {
  ClientWriteRequestOnDuplicateWrites,
  ClientWriteRequestOnMissingDeletes,
  ConsistencyPreference,
  CredentialsMethod,
  FgaApiError,
  OpenFgaClient,
  type TupleKey,
  type WriteAuthorizationModelRequest,
} from '@openfga/sdk';
import {
  ACCESS_CONTROL_MODEL,
  ACCESS_CONTROL_MODEL_DIGEST,
  accessControlGrants,
  type AccessControlClients,
} from '../model/access-control-model.js';
import {
  AUTHORIZATION_MODEL,
  AUTHORIZATION_MODEL_DIGEST,
  FGA_RELATIONS,
  FGA_TYPES,
  modelDigest,
  type CheckObjectType,
} from '../model/authorization-model.js';
import type { FgaTuple } from '../tuples/tuples.js';

// The only code that talks to OpenFGA (ESLint bans @openfga/sdk elsewhere;
// threat model FGA-1, FGA-2, FGA-4, FGA-6). Three clients with three
// Keycloak client-credentials identities, so each process holds only the
// secret it needs, and OpenFGA's access control (Milestone 1 task 5,
// access-control-model.fga) limits each identity to its methods on the
// server:
// - OpenFgaChecker (the API, `reader`): Check and ListObjects;
// - OpenFgaTupleStore (the sync worker, `reader` and `writer`): Read and
//   Write of tuples;
// - deployAuthorizationModel (the deploy command run by CI,
//   `model_writer`): models.
// The API and the worker check at startup that the server refuses them the
// methods they must not have (verifyMethodLimits), so a server running
// without access control stops them instead of silently trusting them.
//
// Every query and write names the pinned authorization_model_id (FGA-2), and
// every query context is built here from server values only (FGA-4).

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

function client(settings: {
  readonly apiUrl: string;
  readonly storeId?: string;
  readonly authorizationModelId?: string;
  readonly credentials: OpenFgaCredentials;
  readonly timeoutMs: number;
}): OpenFgaClient {
  return new OpenFgaClient({
    apiUrl: settings.apiUrl,
    ...(settings.storeId === undefined ? {} : { storeId: settings.storeId }),
    ...(settings.authorizationModelId === undefined
      ? {}
      : { authorizationModelId: settings.authorizationModelId }),
    // Client credentials, never a preshared key: OpenFGA's access control
    // needs the caller's client ID from an OIDC token (FGA-1). The SDK
    // caches the token until shortly before it expires.
    credentials: {
      method: CredentialsMethod.ClientCredentials,
      config: {
        apiTokenIssuer: settings.credentials.tokenUrl,
        apiAudience: settings.credentials.audience,
        clientId: settings.credentials.clientId,
        clientSecret: settings.credentials.clientSecret,
      },
    },
    // One quick retry at most: the guard fails closed rather than wait (FGA-6).
    retryParams: { maxRetry: 1, minWaitInMs: 50 },
    baseOptions: { timeout: settings.timeoutMs },
  });
}

/**
 * A tuple the sync never produces (the nil UUID is never a core id), for
 * the Write probe. The probe deletes it with "missing is an error", so a
 * server that wrongly allows the call answers 400 and changes nothing.
 */
const PROBE_TUPLE = {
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
const PROBE_MODEL: WriteAuthorizationModelRequest = {
  schema_version: '1.1',
  type_definitions: [
    {
      type: 'ivu_method_limit_probe',
      relations: { probe: { computedUserset: { relation: 'missing' } } },
      metadata: { relations: { probe: { directly_related_user_types: [] } } },
    },
  ],
};

/**
 * True for OpenFGA's access-control refusal: error code `forbidden` ("the
 * principal is not authorized to perform the action"). OpenFGA v1.23.1
 * sends it with HTTP 401 (task 5 spike), so the code decides, not the
 * status; a failed sign-in is also 401 but with another code
 * (`invalid_claims`, `bearer_token_missing`, ...).
 */
export function isAccessControlRefusal(error: unknown): boolean {
  if (!(error instanceof FgaApiError)) return false;
  const code = (error.responseData as { code?: unknown } | undefined)?.code;
  return (error.statusCode === 401 || error.statusCode === 403) && code === 'forbidden';
}

/**
 * Calls a method this process must not have and requires OpenFGA's
 * access-control refusal. Anything else stops the process (fail closed): a
 * success or a validation error means the server let the call through; any
 * other failure means the limits could not be confirmed.
 */
async function expectRefused(method: string, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    if (isAccessControlRefusal(error)) return;
    if (error instanceof FgaApiError && (error.statusCode === 400 || error.statusCode === 422)) {
      throw new MethodLimitsMissingError(
        `OpenFGA accepted ${method} from this process's credentials (it failed only on the probe's content): access control is off or grants too much (FGA-1)`,
      );
    }
    throw new AuthorizationUnavailableError(
      `cannot confirm OpenFGA refuses ${method} to this process`,
      { cause: error },
    );
  }
  throw new MethodLimitsMissingError(
    `OpenFGA allowed ${method} to this process's credentials: access control is off or grants too much (FGA-1)`,
  );
}

async function expectWriteRefused(fga: OpenFgaClient, authorizationModelId: string): Promise<void> {
  await expectRefused('Write', () =>
    fga.write(
      { deletes: [PROBE_TUPLE] },
      {
        authorizationModelId,
        conflict: { onMissingDeletes: ClientWriteRequestOnMissingDeletes.Error },
      },
    ),
  );
}

async function expectModelWriteRefused(fga: OpenFgaClient): Promise<void> {
  await expectRefused('WriteAuthorizationModel', () => fga.writeAuthorizationModel(PROBE_MODEL));
}

/** The API's client: Check and ListObjects with the pinned model. */
export class OpenFgaChecker implements AuthorizationChecker {
  private readonly fga: OpenFgaClient;

  constructor(
    private readonly settings: OpenFgaSettings,
    /** ListObjects result cap; the server has the same cap and a deadline. */
    private readonly listMaxResults: number,
  ) {
    this.fga = client(settings);
  }

  async check(query: PermissionQuery): Promise<boolean> {
    try {
      const response = await this.fga.check(
        {
          user: `${FGA_TYPES.person}:${query.personId}`,
          relation: FGA_RELATIONS.acts,
          object: `${query.object.type}:${query.object.id}`,
          context: queryContext(query),
        },
        { authorizationModelId: this.settings.authorizationModelId },
      );
      return response.allowed === true;
    } catch (error) {
      throw new AuthorizationUnavailableError('OpenFGA check failed', { cause: error });
    }
  }

  async listObjects(query: ListQuery): Promise<ListResult> {
    let objects: string[];
    try {
      const response = await this.fga.listObjects(
        {
          user: `${FGA_TYPES.person}:${query.personId}`,
          relation: FGA_RELATIONS.acts,
          type: query.type,
          context: queryContext(query),
        },
        { authorizationModelId: this.settings.authorizationModelId },
      );
      objects = response.objects;
    } catch (error) {
      throw new AuthorizationUnavailableError('OpenFGA list failed', { cause: error });
    }
    const prefix = `${query.type}:`;
    const ids = objects
      .filter((object) => object.startsWith(prefix))
      .map((object) => object.slice(prefix.length))
      .sort();
    // The server stops at its own cap without saying so: a full page at
    // either cap may be cut short (task 13 review N1).
    const cap = Math.min(this.listMaxResults, LIST_OBJECTS_SERVER_CAP);
    return { ids: ids.slice(0, cap), truncated: ids.length >= cap };
  }

  /**
   * Refuses to run against a model that is not the reviewed one: the pinned
   * id must name a model whose content has the reviewed digest (FGA-2).
   */
  async verifyPinnedModel(): Promise<void> {
    await verifyPinnedModel(this.fga, this.settings.authorizationModelId);
  }

  /**
   * Refuses to run unless OpenFGA refuses this process Write and model
   * writes (FGA-1): the API only reads, so a server that would let its
   * credentials change tuples or models runs without per-method limits.
   */
  async verifyMethodLimits(): Promise<void> {
    await expectWriteRefused(this.fga, this.settings.authorizationModelId);
    await expectModelWriteRefused(this.fga);
  }
}

async function verifyPinnedModel(
  fga: OpenFgaClient,
  authorizationModelId: string,
  expected: { readonly digest: string; readonly file: string } = {
    digest: AUTHORIZATION_MODEL_DIGEST,
    file: 'authorization-model.json',
  },
): Promise<void> {
  let model;
  try {
    model = (await fga.readAuthorizationModel({ authorizationModelId })).authorization_model;
  } catch (error) {
    throw new AuthorizationUnavailableError('cannot read the pinned model', { cause: error });
  }
  if (model === undefined || modelDigest(model) !== expected.digest) {
    throw new UnreviewedModelError(
      `the pinned OpenFGA model is not the reviewed model (${expected.file})`,
    );
  }
}

function fromKey(key: TupleKey): FgaTuple {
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

function toKey(tuple: FgaTuple): TupleKey {
  return {
    user: tuple.user,
    relation: tuple.relation,
    object: tuple.object,
    ...(tuple.condition === undefined
      ? {}
      : { condition: { name: tuple.condition.name, context: { ...tuple.condition.context } } }),
  };
}

/** Largest page OpenFGA serves for Read. */
const READ_PAGE_SIZE = 100;
/** OpenFGA accepts at most 100 writes and deletes per request by default. */
const WRITE_CHUNK = 100;

/** The sync worker's client: reads and writes tuples with the pinned model. */
export class OpenFgaTupleStore {
  private readonly fga: OpenFgaClient;

  constructor(private readonly settings: OpenFgaSettings) {
    this.fga = client(settings);
  }

  /** Refuses a pinned model that is not the reviewed one (FGA-2), like the API. */
  async verifyPinnedModel(): Promise<void> {
    await verifyPinnedModel(this.fga, this.settings.authorizationModelId);
  }

  /**
   * Refuses to run unless OpenFGA refuses this process model writes
   * (FGA-1, FGA-2): only the deploy command writes models.
   */
  async verifyMethodLimits(): Promise<void> {
    await expectModelWriteRefused(this.fga);
  }

  /** Every tuple in the store, or those matching the filter. */
  async read(
    filter: { user?: string; relation?: string; object?: string } = {},
  ): Promise<FgaTuple[]> {
    const tuples: FgaTuple[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await this.fga.read(filter, {
        pageSize: READ_PAGE_SIZE,
        consistency: ConsistencyPreference.HigherConsistency,
        ...(continuationToken ? { continuationToken } : {}),
      });
      tuples.push(...page.tuples.map((tuple) => fromKey(tuple.key)));
      continuationToken = page.continuation_token || undefined;
    } while (continuationToken !== undefined);
    return tuples;
  }

  /**
   * Deletes, then writes. Two steps because one request may not delete and
   * write the same tuple, which a changed condition needs. A tuple already
   * gone or already present is not an error, so a retried sync is safe.
   */
  async apply(change: {
    readonly writes: readonly FgaTuple[];
    readonly deletes: readonly FgaTuple[];
  }): Promise<void> {
    const options = {
      authorizationModelId: this.settings.authorizationModelId,
      conflict: {
        onDuplicateWrites: ClientWriteRequestOnDuplicateWrites.Ignore,
        onMissingDeletes: ClientWriteRequestOnMissingDeletes.Ignore,
      },
    };
    for (let i = 0; i < change.deletes.length; i += WRITE_CHUNK) {
      const deletes = change.deletes.slice(i, i + WRITE_CHUNK).map((tuple) => {
        const key = toKey(tuple);
        return { user: key.user, relation: key.relation, object: key.object };
      });
      await this.fga.write({ deletes }, options);
    }
    for (let i = 0; i < change.writes.length; i += WRITE_CHUNK) {
      await this.fga.write({ writes: change.writes.slice(i, i + WRITE_CHUNK).map(toKey) }, options);
    }
  }
}

/** Result of a model deployment. */
export interface DeployedModel {
  readonly storeId: string;
  readonly authorizationModelId: string;
  readonly digest: string;
}

/**
 * Writes the reviewed model to the store and checks what OpenFGA kept.
 * Only the deploy command run by CI calls this (FGA-2), with the
 * `model_writer` client; OpenFGA models are immutable, so each deployment
 * gets a new id that the API is then pinned to.
 */
export async function deployAuthorizationModel(settings: {
  readonly apiUrl: string;
  readonly storeId: string;
  readonly credentials: OpenFgaCredentials;
  readonly timeoutMs: number;
}): Promise<DeployedModel> {
  const fga = client(settings);
  const written = await fga.writeAuthorizationModel(AUTHORIZATION_MODEL);
  await verifyPinnedModel(fga, written.authorization_model_id);
  return {
    storeId: settings.storeId,
    authorizationModelId: written.authorization_model_id,
    digest: AUTHORIZATION_MODEL_DIGEST,
  };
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

/**
 * Sets up OpenFGA's access control (Milestone 1 task 5; FGA-1). Runs only
 * against the bootstrap server: the same datastore served with access
 * control off, which only an operator can start. With `createStores`
 * it creates the access-control store and the IVU store when their ids
 * are not given; without it a missing id is an error, so a forgotten
 * setting never moves the grants to a new, empty store. It writes the reviewed access control model when the given model id is
 * missing or not the reviewed one, and then makes the access-control
 * tuples exactly the grants of accessControlGrants(): it deletes every
 * other tuple, so a stale or hand-written grant does not survive a run.
 * Safe to run again.
 */
export async function bootstrapAccessControl(settings: {
  readonly apiUrl: string;
  readonly credentials: OpenFgaCredentials;
  readonly timeoutMs: number;
  readonly accessControlStoreId: string | undefined;
  readonly accessControlModelId: string | undefined;
  readonly storeId: string | undefined;
  readonly clients: AccessControlClients;
  /** Create the stores whose ids are not given (first setup only). */
  readonly createStores: boolean;
}): Promise<AccessControlBootstrapResult> {
  if (
    !settings.createStores &&
    (settings.accessControlStoreId === undefined || settings.storeId === undefined)
  ) {
    throw new MissingStoreError(
      'OPENFGA_ACCESS_CONTROL_STORE_ID and OPENFGA_STORE_ID are required; only a first setup creates stores (--create-stores)',
    );
  }
  const created: ('accessControlStore' | 'accessControlModel' | 'store')[] = [];
  const admin = client(settings);
  let accessControlStoreId = settings.accessControlStoreId;
  if (accessControlStoreId === undefined) {
    accessControlStoreId = (await admin.createStore({ name: 'ivu-access-control' })).id;
    created.push('accessControlStore');
  }
  let storeId = settings.storeId;
  if (storeId === undefined) {
    storeId = (await admin.createStore({ name: 'ivu' })).id;
    created.push('store');
  }
  const control = client({ ...settings, storeId: accessControlStoreId });
  let accessControlModelId = settings.accessControlModelId;
  if (accessControlModelId !== undefined) {
    try {
      await verifyPinnedModel(control, accessControlModelId, {
        digest: ACCESS_CONTROL_MODEL_DIGEST,
        file: 'access-control-model.json',
      });
    } catch (error) {
      if (!(error instanceof UnreviewedModelError)) throw error;
      accessControlModelId = undefined;
    }
  }
  if (accessControlModelId === undefined) {
    accessControlModelId = (await control.writeAuthorizationModel(ACCESS_CONTROL_MODEL))
      .authorization_model_id;
    await verifyPinnedModel(control, accessControlModelId, {
      digest: ACCESS_CONTROL_MODEL_DIGEST,
      file: 'access-control-model.json',
    });
    created.push('accessControlModel');
  }

  const desired = accessControlGrants(storeId, settings.clients);
  const key = (tuple: { user: string; relation: string; object: string }) =>
    `${tuple.user}|${tuple.relation}|${tuple.object}`;
  const existing: TupleKey[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await control.read(
      {},
      {
        pageSize: READ_PAGE_SIZE,
        consistency: ConsistencyPreference.HigherConsistency,
        ...(continuationToken ? { continuationToken } : {}),
      },
    );
    existing.push(...page.tuples.map((tuple) => tuple.key));
    continuationToken = page.continuation_token || undefined;
  } while (continuationToken !== undefined);
  const wanted = new Set(desired.map(key));
  const present = new Set(existing.map(key));
  const deletes = existing
    .filter((tuple) => !wanted.has(key(tuple)))
    .map(({ user, relation, object }) => ({ user, relation, object }));
  const writes = desired.filter((tuple) => !present.has(key(tuple)));
  const options = {
    authorizationModelId: accessControlModelId,
    conflict: {
      onDuplicateWrites: ClientWriteRequestOnDuplicateWrites.Ignore,
      onMissingDeletes: ClientWriteRequestOnMissingDeletes.Ignore,
    },
  };
  for (let i = 0; i < deletes.length; i += WRITE_CHUNK) {
    await control.write({ deletes: deletes.slice(i, i + WRITE_CHUNK) }, options);
  }
  if (writes.length > 0) await control.write({ writes: [...writes] }, options);
  return {
    accessControlStoreId,
    accessControlModelId,
    storeId,
    created,
    written: writes.length,
    deleted: deletes.length,
  };
}
