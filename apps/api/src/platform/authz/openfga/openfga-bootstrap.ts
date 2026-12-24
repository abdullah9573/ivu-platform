import type { OpenFgaClient } from '@openfga/sdk';
import {
  ACCESS_CONTROL_MODEL,
  ACCESS_CONTROL_MODEL_DIGEST,
  accessControlGrants,
  type AccessControlClients,
} from '../model/access-control-model.js';
import { AUTHORIZATION_MODEL, AUTHORIZATION_MODEL_DIGEST } from '../model/authorization-model.js';
import {
  UnreviewedModelError,
  client,
  readAllTupleKeys,
  verifyPinnedModel,
  writeAccessControlChange,
  type OpenFgaCredentials,
} from './openfga-clients.js';

// The deploy command's and the access-control bootstrap's use of OpenFGA
// (Milestone 0 task 13, Milestone 1 task 5; FGA-1, FGA-2): the reviewed
// model written by CI's `model_writer`, and the access-control store set
// up by an operator on the bootstrap server. The SDK calls themselves stay
// in openfga-clients.ts, the only file that imports @openfga/sdk values.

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

/** What one bootstrap run is given. */
interface BootstrapSettings {
  readonly apiUrl: string;
  readonly credentials: OpenFgaCredentials;
  readonly timeoutMs: number;
  readonly accessControlStoreId: string | undefined;
  readonly accessControlModelId: string | undefined;
  readonly storeId: string | undefined;
  readonly clients: AccessControlClients;
  /** Create the stores whose ids are not given (first setup only). */
  readonly createStores: boolean;
}

/** A setting the run created. */
type Created = 'accessControlStore' | 'accessControlModel' | 'store';

/** The two stores, created when allowed and missing (the caller checked the flag). */
async function ensureStores(
  settings: BootstrapSettings,
  created: Created[],
): Promise<{ accessControlStoreId: string; storeId: string }> {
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
  return { accessControlStoreId, storeId };
}

/** The reviewed access-control model's id: the given one if reviewed, else a newly written one. */
async function ensureAccessControlModel(
  control: OpenFgaClient,
  givenModelId: string | undefined,
  created: Created[],
): Promise<string> {
  let accessControlModelId = givenModelId;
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

  return accessControlModelId;
}

/** Makes the access-control tuples exactly `desired`: other tuples are deleted. */
async function syncAccessControlGrants(
  control: OpenFgaClient,
  accessControlModelId: string,
  desired: ReturnType<typeof accessControlGrants>,
): Promise<{ written: number; deleted: number }> {
  const key = (tuple: { user: string; relation: string; object: string }) =>
    `${tuple.user}|${tuple.relation}|${tuple.object}`;
  const existing = await readAllTupleKeys(control);
  const wanted = new Set(desired.map(key));
  const present = new Set(existing.map(key));
  const deletes = existing
    .filter((tuple) => !wanted.has(key(tuple)))
    .map(({ user, relation, object }) => ({ user, relation, object }));
  const writes = desired.filter((tuple) => !present.has(key(tuple)));
  await writeAccessControlChange(control, accessControlModelId, deletes, writes);
  return { written: writes.length, deleted: deletes.length };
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
export async function bootstrapAccessControl(
  settings: BootstrapSettings,
): Promise<AccessControlBootstrapResult> {
  if (
    !settings.createStores &&
    (settings.accessControlStoreId === undefined || settings.storeId === undefined)
  ) {
    throw new MissingStoreError(
      'OPENFGA_ACCESS_CONTROL_STORE_ID and OPENFGA_STORE_ID are required; only a first setup creates stores (--create-stores)',
    );
  }
  const created: Created[] = [];
  const { accessControlStoreId, storeId } = await ensureStores(settings, created);
  const control = client({ ...settings, storeId: accessControlStoreId });
  const accessControlModelId = await ensureAccessControlModel(
    control,
    settings.accessControlModelId,
    created,
  );
  const { written, deleted } = await syncAccessControlGrants(
    control,
    accessControlModelId,
    accessControlGrants(storeId, settings.clients),
  );
  return {
    accessControlStoreId,
    accessControlModelId,
    storeId,
    created,
    written,
    deleted,
  };
}
