// Local Keycloak settings for the demo stack (`pnpm demo:up`), applied
// through the admin API of the local realm only, never in realm-ivu.json:
//
// 1. /.env.identity-jobs with the secret Keycloak generated for the client
//    ivu-api-identity-admin on realm import (identity-jobs.env.example), so
//    the local worker runs its identity jobs; rewritten whenever it differs
//    (a reset imports the realm again with a new secret).
// 2. The realm's mail server: the local Mailpit (docker/mailpit), so the
//    enrolment and account-setup links the identity jobs send through
//    Keycloak arrive at http://localhost:8025 instead of failing.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adminCall, adminSession, clientSecret } from './keycloak-admin.js';
import { localEnv, readEnvFile, ROOT } from './env.js';

const FILE = '.env.identity-jobs';

const session = await adminSession(localEnv());

const current = readEnvFile(FILE).IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET;
const secret = await clientSecret(session, 'ivu-api-identity-admin');
if (current !== secret) {
  writeFileSync(
    join(ROOT, FILE),
    '# Written by scripts/local-demo/keycloak-local-setup.js for local work only.\n' +
      `IDENTITY_JOBS_KEYCLOAK_ADMIN_SECRET=${secret}\n` +
      'IDENTITY_JOBS_KEYCLOAK_ADMIN_CLIENT_ID=ivu-api-identity-admin\n',
    { mode: 0o600 },
  );
  console.log('local-demo: wrote .env.identity-jobs (the local Keycloak client secret)');
}

const realm = await adminCall(session, 'GET', '');
if (realm.smtpServer?.host !== 'mailpit') {
  await adminCall(session, 'PUT', '', {
    smtpServer: {
      host: 'mailpit',
      port: '1025',
      from: 'keycloak@example.com',
      fromDisplayName: 'IVU local Keycloak',
      auth: 'false',
      ssl: 'false',
      starttls: 'false',
    },
  });
  console.log('local-demo: the local realm now sends its mail to Mailpit');
}
