import type { WriteAuthorizationModelRequest } from '@openfga/sdk';
import reviewedModel from './access-control-model.json' with { type: 'json' };
import { modelDigest } from './authorization-model.js';

// OpenFGA's own access control (Milestone 1 task 5; threat model FGA-1):
// access-control-model.fga is the reviewed source, access-control-model.json
// its compiled file snapshot (model.spec.ts). Only `authz:bootstrap` writes
// it, to the access-control store that OpenFGA reads on every call.

/** The compiled, reviewed access control model. */
export const ACCESS_CONTROL_MODEL: WriteAuthorizationModelRequest =
  reviewedModel as unknown as WriteAuthorizationModelRequest;

/** Digest of the reviewed access control model (same digest as the IVU model's). */
export const ACCESS_CONTROL_MODEL_DIGEST = modelDigest(ACCESS_CONTROL_MODEL);

/** Store-level relations OpenFGA's access control grants to an application. */
export const ACCESS_CONTROL_ROLES = ['reader', 'writer', 'model_writer'] as const;

/** One of the store-level roles IVU uses. */
export type AccessControlRole = (typeof ACCESS_CONTROL_ROLES)[number];

/** The Keycloak client IDs of the three OpenFGA callers. */
export interface AccessControlClients {
  /** The API: Check and ListObjects. */
  readonly api: string;
  /** The tuple sync worker: Read and Write of tuples. */
  readonly sync: string;
  /** The model deployment (CI): WriteAuthorizationModel. */
  readonly deploy: string;
}

/** One access-control tuple: an application's role on a store. */
export interface AccessControlGrant {
  readonly user: string;
  readonly relation: AccessControlRole;
  readonly object: string;
}

/**
 * The complete set of access-control tuples for one IVU store (FGA-1):
 * every other tuple in the access-control store is removed by the
 * bootstrap. The sync worker is `reader` as well as `writer` because the
 * model's `writer` does not include Read (the drift check reads every
 * tuple) or reading the pinned model; nobody is `admin`.
 */
export function accessControlGrants(
  storeId: string,
  clients: AccessControlClients,
): readonly AccessControlGrant[] {
  const ids = [clients.api, clients.sync, clients.deploy];
  if (new Set(ids).size !== ids.length) {
    throw new Error('the API, sync and deploy OpenFGA clients must be three different clients');
  }
  const store = `store:${storeId}`;
  return [
    { user: `application:${clients.api}`, relation: 'reader', object: store },
    { user: `application:${clients.sync}`, relation: 'reader', object: store },
    { user: `application:${clients.sync}`, relation: 'writer', object: store },
    { user: `application:${clients.deploy}`, relation: 'model_writer', object: store },
  ];
}
