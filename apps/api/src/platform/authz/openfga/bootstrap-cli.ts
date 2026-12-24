import { parseArgs } from 'node:util';
import { exitOnConfigError, parseAuthzBootstrapConfig } from '../../config/config.js';
import { bootstrapAccessControl } from './openfga-clients.js';
import { MissingStoreError } from './openfga-types.js';

// OpenFGA access-control bootstrap (threat model FGA-1; Milestone 1 task 5).
// Run by an operator, never by the API or the worker, against the bootstrap
// server: the OpenFGA datastore served with access control off (locally
// `pnpm dev:openfga-bootstrap`, docker/README.md). On a first setup
// (--create-stores) it creates the access-control store and the IVU store
// when their ids are not set; otherwise both ids are required. It writes
// the access control model when its id is missing or not the reviewed
// one, then makes the access-control tuples exactly the reviewed grants
// (access-control-model.ts): API `reader`, sync worker `reader` and
// `writer`, deploy `model_writer`; every other tuple is deleted. Signs in
// as the deploy client. Build first, then:
//   pnpm --filter @ivu/api authz:bootstrap                  ids set
//   pnpm --filter @ivu/api authz:bootstrap --create-stores  first setup
// Copy the printed ids into the settings of the OpenFGA server
// (OPENFGA_ACCESS_CONTROL_*) and of the API, worker and deploy
// (OPENFGA_STORE_ID), then deploy the model with authz:deploy-model.

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { 'create-stores': { type: 'boolean' } }, strict: true });
  let config;
  try {
    config = parseAuthzBootstrapConfig(process.env);
  } catch (error) {
    exitOnConfigError(error);
  }
  let result;
  try {
    result = await bootstrapAccessControl({
      apiUrl: config.OPENFGA_BOOTSTRAP_API_URL,
      credentials: {
        tokenUrl: config.OPENFGA_TOKEN_URL,
        audience: config.OPENFGA_TOKEN_AUDIENCE,
        clientId: config.OPENFGA_DEPLOY_CLIENT_ID,
        clientSecret: config.OPENFGA_DEPLOY_CLIENT_SECRET,
      },
      timeoutMs: config.OPENFGA_TIMEOUT_MS,
      accessControlStoreId: config.OPENFGA_ACCESS_CONTROL_STORE_ID,
      accessControlModelId: config.OPENFGA_ACCESS_CONTROL_MODEL_ID,
      storeId: config.OPENFGA_STORE_ID,
      clients: {
        api: config.OPENFGA_API_CLIENT_ID,
        sync: config.OPENFGA_SYNC_CLIENT_ID,
        deploy: config.OPENFGA_DEPLOY_CLIENT_ID,
      },
      createStores: values['create-stores'] === true,
    });
  } catch (error) {
    if (!(error instanceof MissingStoreError)) throw error;
    write(process.stderr, error.message);
    return 2;
  }
  write(process.stdout, `OPENFGA_ACCESS_CONTROL_STORE_ID=${result.accessControlStoreId}`);
  write(process.stdout, `OPENFGA_ACCESS_CONTROL_MODEL_ID=${result.accessControlModelId}`);
  write(process.stdout, `OPENFGA_STORE_ID=${result.storeId}`);
  write(
    process.stdout,
    `Created: ${result.created.join(', ') || 'nothing'}; grants written ${result.written}, other tuples deleted ${result.deleted}.`,
  );
  return 0;
}

process.exitCode = await main();
