import {
  ClientWriteRequestOnDuplicateWrites,
  ClientWriteRequestOnMissingDeletes,
  ConsistencyPreference,
  CredentialsMethod,
  OpenFgaClient,
  type TupleKey,
} from '@openfga/sdk';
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
// credentials, so each process holds only the key it needs:
// - OpenFgaChecker (the API): Check and ListObjects only;
// - OpenFgaTupleStore (the sync worker): Read and Write of tuples;
// - deployAuthorizationModel (the deploy command run by CI): models.
// OpenFGA preshared keys are not limited by method, so the split is in
// code and in who holds which key; per-method limits on the server are an
// open point for Milestone 1 task 5 (decision log 2026-12-19).
//
// Every query and write names the pinned authorization_model_id (FGA-2), and
// every query context is built here from server values only (FGA-4).

/** Where OpenFGA is and which store and model to use. */
export interface OpenFgaSettings {
  readonly apiUrl: string;
  readonly storeId: string;
  /** The reviewed model's id, pinned by configuration (FGA-2). */
  readonly authorizationModelId: string;
  /** The preshared key of this process (API, sync worker or deploy). */
  readonly apiKey: string;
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

function client(settings: OpenFgaSettings, withModel: boolean): OpenFgaClient {
  return new OpenFgaClient({
    apiUrl: settings.apiUrl,
    storeId: settings.storeId,
    ...(withModel ? { authorizationModelId: settings.authorizationModelId } : {}),
    credentials: { method: CredentialsMethod.ApiToken, config: { token: settings.apiKey } },
    // One quick retry at most: the guard fails closed rather than wait (FGA-6).
    retryParams: { maxRetry: 1, minWaitInMs: 50 },
    baseOptions: { timeout: settings.timeoutMs },
  });
}

/** The API's client: Check and ListObjects with the pinned model. */
export class OpenFgaChecker implements AuthorizationChecker {
  private readonly fga: OpenFgaClient;

  constructor(
    private readonly settings: OpenFgaSettings,
    /** ListObjects result cap; the server has the same cap and a deadline. */
    private readonly listMaxResults: number,
  ) {
    this.fga = client(settings, true);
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
}

async function verifyPinnedModel(fga: OpenFgaClient, authorizationModelId: string): Promise<void> {
  let model;
  try {
    model = (await fga.readAuthorizationModel({ authorizationModelId })).authorization_model;
  } catch (error) {
    throw new AuthorizationUnavailableError('cannot read the pinned model', { cause: error });
  }
  if (model === undefined || modelDigest(model) !== AUTHORIZATION_MODEL_DIGEST) {
    throw new UnreviewedModelError(
      'the pinned OpenFGA model is not the reviewed model (authorization-model.json)',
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
    this.fga = client(settings, true);
  }

  /** Refuses a pinned model that is not the reviewed one (FGA-2), like the API. */
  async verifyPinnedModel(): Promise<void> {
    await verifyPinnedModel(this.fga, this.settings.authorizationModelId);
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
 * Only the deploy command run by CI calls this (FGA-2); OpenFGA models are
 * immutable, so each deployment gets a new id that the API is then pinned to.
 */
export async function deployAuthorizationModel(settings: {
  readonly apiUrl: string;
  readonly storeId: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
}): Promise<DeployedModel> {
  const fga = client({ ...settings, authorizationModelId: '' }, false);
  const written = await fga.writeAuthorizationModel(AUTHORIZATION_MODEL);
  await verifyPinnedModel(fga, written.authorization_model_id);
  return {
    storeId: settings.storeId,
    authorizationModelId: written.authorization_model_id,
    digest: AUTHORIZATION_MODEL_DIGEST,
  };
}

/**
 * Creates a store (first local deployment only; in AWS the store is
 * created once by the deploy pipeline). Returns its id.
 */
export async function createAuthorizationStore(settings: {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly name: string;
}): Promise<string> {
  const fga = new OpenFgaClient({
    apiUrl: settings.apiUrl,
    credentials: { method: CredentialsMethod.ApiToken, config: { token: settings.apiKey } },
    baseOptions: { timeout: settings.timeoutMs },
  });
  return (await fga.createStore({ name: settings.name })).id;
}
