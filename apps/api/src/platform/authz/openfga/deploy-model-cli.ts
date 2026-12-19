import { parseArgs } from 'node:util';
import { exitOnConfigError, parseAuthzDeployConfig } from '../../config/config.js';
import { AUTHORIZATION_MODEL_DIGEST } from '../model/authorization-model.js';
import { createAuthorizationStore, deployAuthorizationModel } from './openfga-clients.js';

// Model deployment (threat model FGA-2; Milestone 0 task 13). Models reach
// OpenFGA only through this command, run by CI with the deploy key
// (OPENFGA_DEPLOY_KEY, never held by the API or the worker). It writes the
// reviewed model (authorization-model.json), reads it back and checks its
// digest, then prints the new authorization_model_id, which the API and the
// sync worker are pinned to through OPENFGA_AUTHORIZATION_MODEL_ID. Build
// first, then:
//   pnpm --filter @ivu/api authz:deploy-model                   existing store
//   pnpm --filter @ivu/api authz:deploy-model --create-store    first local run

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { 'create-store': { type: 'boolean' } }, strict: true });
  let config;
  try {
    config = parseAuthzDeployConfig(process.env);
  } catch (error) {
    exitOnConfigError(error);
  }
  const target = {
    apiUrl: config.OPENFGA_API_URL,
    apiKey: config.OPENFGA_DEPLOY_KEY,
    timeoutMs: config.OPENFGA_TIMEOUT_MS,
  };
  let storeId = config.OPENFGA_STORE_ID;
  if (storeId === undefined) {
    if (values['create-store'] !== true) {
      write(process.stderr, 'OPENFGA_STORE_ID is not set; pass --create-store to create one.');
      return 2;
    }
    storeId = await createAuthorizationStore({ ...target, name: 'ivu' });
    write(process.stdout, `OPENFGA_STORE_ID=${storeId}`);
  }
  const deployed = await deployAuthorizationModel({ ...target, storeId });
  write(process.stdout, `OPENFGA_AUTHORIZATION_MODEL_ID=${deployed.authorizationModelId}`);
  write(process.stdout, `Model digest ${AUTHORIZATION_MODEL_DIGEST} verified after the write.`);
  return 0;
}

process.exitCode = await main();
