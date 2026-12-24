import { exitOnConfigError, parseAuthzDeployConfig } from '../../config/config.js';
import { AUTHORIZATION_MODEL_DIGEST } from '../model/authorization-model.js';
import { deployAuthorizationModel } from './openfga-bootstrap.js';

// Model deployment (threat model FGA-1, FGA-2; Milestone 0 task 13,
// Milestone 1 task 5). Models reach OpenFGA only through this command, run
// by CI as the deploy client (OPENFGA_DEPLOY_CLIENT_SECRET, never held by
// the API or the worker), whose only OpenFGA role is `model_writer`. It
// writes the reviewed model (authorization-model.json), reads it back and
// checks its digest, then prints the new authorization_model_id, which the
// API and the sync worker are pinned to through
// OPENFGA_AUTHORIZATION_MODEL_ID. The store comes from `authz:bootstrap`
// (the deploy client cannot create stores). Build first, then:
//   pnpm --filter @ivu/api authz:deploy-model

function write(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`);
}

async function main(): Promise<number> {
  let config;
  try {
    config = parseAuthzDeployConfig(process.env);
  } catch (error) {
    exitOnConfigError(error);
  }
  const deployed = await deployAuthorizationModel({
    apiUrl: config.OPENFGA_API_URL,
    storeId: config.OPENFGA_STORE_ID,
    credentials: {
      tokenUrl: config.OPENFGA_TOKEN_URL,
      audience: config.OPENFGA_TOKEN_AUDIENCE,
      clientId: config.OPENFGA_DEPLOY_CLIENT_ID,
      clientSecret: config.OPENFGA_DEPLOY_CLIENT_SECRET,
    },
    timeoutMs: config.OPENFGA_TIMEOUT_MS,
  });
  write(process.stdout, `OPENFGA_AUTHORIZATION_MODEL_ID=${deployed.authorizationModelId}`);
  write(process.stdout, `Model digest ${AUTHORIZATION_MODEL_DIGEST} verified after the write.`);
  return 0;
}

process.exitCode = await main();
