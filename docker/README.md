# Local development stack

Docker Compose services for **local development only** (ADR-009 in `docs/architecture/01-tech-stack-and-architecture.md`). Staging and production run on AWS (ECS, Aurora, ElastiCache, S3, SNS/SQS), defined in `infra/`, never with Compose.

## Start and stop

For the whole platform with the web app on the real API and seeded fake data (`pnpm demo:up`, `pnpm seed:demo`), see `docs/runbooks/local-demo.md`. The commands below start the containers only.

Needs Docker with Compose v2 (`docker compose`) and `bash`. Run from the repository root:

```bash
cp .env.example .env   # once; local-only fake values, git-ignored, never commit it
pnpm dev:openfga-bootstrap  # once (and after a reset): OpenFGA access control, see "OpenFGA" below
pnpm dev:up            # build and start every service, wait until all are healthy
pnpm dev:logs          # follow all logs; or name services: pnpm dev:logs keycloak openfga
pnpm dev:down          # stop and remove the containers; data volumes are kept
pnpm dev:reset         # remove containers AND all data volumes (asks to type "yes")
pnpm dev:reset --yes   # the same without the prompt (scripts, CI)
```

`pnpm dev:up` fails if `.env` is missing, or if `OPENFGA_ACCESS_CONTROL_STORE_ID` and `OPENFGA_ACCESS_CONTROL_MODEL_ID` are empty (run `pnpm dev:openfga-bootstrap` first). It waits up to 300 seconds; to change that, set the shell variable `DEV_STACK_WAIT_TIMEOUT` (seconds) when running it, for example `DEV_STACK_WAIT_TIMEOUT=600 pnpm dev:up` (it is not read from `.env`). The scripts live in `scripts/dev-stack.sh`.

## Services and ports

Every port is published on `127.0.0.1` only. Inside the Compose network, services reach each other by service name (`postgres:5432`, `valkey:6379`, `keycloak:8080`, `openfga:8080`, `aws-emulator:4566`, `mailpit:8025`). Host ports can be changed in `.env`.

| Service | Image | Host address | What it is for |
|---|---|---|---|
| `postgres` | built from `postgres/Dockerfile` (PostgreSQL 18.7) | `127.0.0.1:5432` | Databases `$IVU_APP_DB` (app, default `ivu`), `keycloak`, `openfga`. Extensions in the app database: `vector`, `btree_gist`, `pg_partman` (schema `partman`) |
| `valkey` | `valkey/valkey:9.1.5-trixie` | `127.0.0.1:6379` | Cache and BullMQ queues (ElastiCache for Valkey in AWS). Per-service ACL users, default user off (see "Valkey" below); `noeviction`; append-only file on |
| `keycloak` | `quay.io/keycloak/keycloak:26.8.3` | `http://localhost:8180` | Identity (OIDC). Realm `ivu` imported from `keycloak/realm-ivu.json`; admin console at `/admin` with `KEYCLOAK_ADMIN_*` |
| `openfga-migrate` | `openfga/openfga:v1.23.1` | — | One-shot: creates or upgrades OpenFGA's tables in the `openfga` database, then exits |
| `openfga` | `openfga/openfga:v1.23.1` | HTTP `127.0.0.1:8090`, gRPC `127.0.0.1:8091` | Authorization, with access control on (see "OpenFGA" below): every call needs a Keycloak client-credentials token of `ivu-openfga-api`, `ivu-openfga-sync` or `ivu-openfga-deploy`, and each may call only its own methods; playground off |
| `openfga-bootstrap` | `openfga/openfga:v1.23.1` | HTTP `127.0.0.1:8092` | Profile `openfga-bootstrap` only: the same datastore with access control **off**, started and stopped again by `pnpm dev:openfga-bootstrap`; never left running |
| `aws-emulator` | `floci/floci:2.7.0-compat` | `http://localhost:4566` | Emulated S3, SNS and SQS (see "AWS emulator" below) |
| `mailpit` | `axllent/mailpit:v1.35.1` | `http://localhost:8025` (web page and API), SMTP `127.0.0.1:1025` | Local mail sink: the worker's email notifications land here instead of Amazon SES (`EMAIL_PROVIDER=local-sink`, Milestone 1 task 7); refused in production |
| `cms-db-init` | `ivu-local/postgres:18.7` | — | One-shot (Milestone 1 task 33): creates the website CMS's own database `cms` with the logins `cms_migrator` (schema) and `cms_app` (rows only), idempotently; the CMS app runs on the host (`pnpm --filter @ivu/cms dev`, port 3200). Profile `cms-db-init`: `pnpm dev:up` runs it once after the stack is healthy (`up --wait` fails on any container that exits). It logs in as the superuser through PostgreSQL's Unix socket, shared in the volume `postgres-socket` (peer authentication as the OS user `postgres`), because the superuser has no TCP login |
| `ai-gateway` | built from `apps/ai-gateway/Dockerfile` | `http://localhost:3300` | Profile `ai-gateway` only (see "AI gateway" below): the AI gateway with the deterministic fake model (Milestone 2 task 17) |

All images are pinned by tag and `@sha256:` digest. To update one, change both in the service's `compose.yaml` (or `postgres/Dockerfile`) and run `pnpm dev:up`.

### PostgreSQL

- **Version:** major 18, the newest major Aurora PostgreSQL supports (Aurora 18.6 is its newest minor at the time of writing). The local major must stay equal to the Aurora major (database design D1).
- **Extensions:** pgvector `0.8.7` (Aurora 18.6 ships 0.8.2; pgvector 1.0 is not on Aurora yet, so the local image stays on 0.8), pg_partman `5.5.1` (Aurora 18.6 ships 5.4.3; the design needs 5.2+), btree_gist (contrib). `uuidv7()` is built in. Package versions are pinned in the Dockerfile.
- **Logins** created by `postgres/init/` on the first start only (empty volume):

  | Login | Purpose |
  |---|---|
  | `postgres` | Superuser, administration only, never used by the app. **No TCP logins** (`pg_hba.conf` rejects them): use the Unix socket inside the container, `docker compose --env-file .env -f docker/compose.yaml exec postgres psql -U postgres` |
  | `app_migrator` | Owns the app database (`$IVU_APP_DB`); runs migrations only, never at runtime (D17). Has `CREATEROLE`, so migrations can create the D17 login roles and the `fn_*` owner roles (decision log, 2026-12-17). Since PostgreSQL 16 it manages only roles it created and cannot grant `SUPERUSER`, `BYPASSRLS` or `REPLICATION` |
  | `keycloak`, `openfga` | Own the `keycloak` and `openfga` databases; each can connect only to its own |

  Application login roles (`app_api`, `app_worker`, …) are **not** created here: they come from migrations (Milestone 0 task 7), so local and cloud match. None of these logins except `postgres` is a superuser or has `BYPASSRLS`, and none can create databases. Nobody but the superuser can connect to the `postgres` maintenance database.
- **Migrations** (Milestone 0 task 7): after `pnpm dev:up`, copy `migrator.env.example` to `.env.migrator` (git-ignored, read only by the migration command, never by the API), then run `pnpm build && pnpm --filter @ivu/api db:migrate --phase all`. It applies the migrations and then the database checks. This creates the D17 login roles (`app_api`, `app_api_hq`, `app_worker`, …) **without passwords**: in AWS the deploy sets credentials; locally, a password step comes with the first task that connects the API to the database (task 8). Integration tests do not use this stack: they start their own PostgreSQL from this same Dockerfile and init scripts through Testcontainers, without the Ryuk clean-up container (`TESTCONTAINERS_RYUK_DISABLED=true`); if a test run crashes, remove the leftover container with `docker ps` and `docker rm -f`.
- Init scripts run only when the data volume is empty. After changing them, run `pnpm dev:reset`.

Connect from the host: `psql "postgresql://app_migrator@127.0.0.1:5432/ivu"` (database name from `IVU_APP_DB`, password from `.env`).

There is no connection pooler yet: Milestone 0 task 8 adds one (PgBouncer) for the D21 pinning and context-leak tests.

### Valkey

The `default` user is off. `valkey/start.sh` renders an ACL file from `.env` onto a tmpfs at start (passwords stored as SHA-256 hashes, never on the command line or on disk):

| User | Keys and channels | Commands |
|---|---|---|
| `api` | `ivu:api:*` | All except `@admin` and `@dangerous`, plus `INFO`, `CLIENT SETNAME/GETNAME/INFO` |
| `worker` | `bull:*` (BullMQ's default prefix) | All except `@admin` and `@dangerous`, plus what BullMQ needs: `INFO` (version and `maxmemory-policy` checks), `CLIENT SETNAME/GETNAME/LIST/INFO` (connection names, worker discovery). Lua scripts (`EVAL`/`EVALSHA`), blocking and stream commands are in the allowed categories |
| `ai_gateway` | `ivu:aigw:*` | `GET`, `SET`, `DEL`, `INCRBY`, `PEXPIRE` in `MULTI`/`EXEC`, `PING`, `INFO`: the AI gateway's tenant quotas, idempotency keys and claimed scope token ids (Milestone 2 tasks 17, 18a). Created only when `VALKEY_AI_GATEWAY_PASSWORD` is set in `.env` |
| `health` | none | `PING` only (container health check) |

Connect: `REDISCLI_AUTH=<password> valkey-cli -h 127.0.0.1 --user api`.

### AI gateway

The AI gateway (`apps/ai-gateway`, Milestone 2 task 17) is not started by `pnpm dev:up`: it needs the migrated database and its role's password first. Once:

1. `pnpm build && pnpm --filter @ivu/api db:migrate --phase all` (creates the `ai` schema and `ai.agent_runs`).
2. Set the role's password as the superuser: `docker compose --env-file .env -f docker/compose.yaml exec postgres psql -U postgres -d ivu -c "ALTER ROLE app_ai_gateway PASSWORD '<DATABASE_AI_GATEWAY_PASSWORD from .env>'"`.
3. Make sure `VALKEY_AI_GATEWAY_PASSWORD` is in `.env` and restart Valkey (`pnpm dev:up`), so the `ai_gateway` ACL user exists.

Then `docker compose --env-file .env -f docker/compose.yaml --profile ai-gateway up -d --build ai-gateway`. It runs the fake model only; run payloads go to the emulated bucket `ivu-local-ai-payloads`. Callers need a token of the Keycloak client `ivu-ai-gateway-caller` (audience `ivu-ai-gateway`; secret in the admin console). Every call also needs a scope token signed by the API: make a local key pair with `node scripts/ai-call-scope-keys.js` and put `AI_CALL_SCOPE_SIGNING_JWK` and `AI_CALL_SCOPE_JWKS` in `.env`. Until an agent version is approved in the registry (HQ routes in task 18b), every call is refused with `agent_config_not_approved` and recorded.

### Keycloak

- Dev mode (`start-dev`) over plain HTTP on `127.0.0.1`. Token issuer: `http://localhost:8180/realms/ivu`; discovery: `http://localhost:8180/realms/ivu/.well-known/openid-configuration`.
- `realm-ivu.json` is the realm as code (Milestone 0 task 11; threat model IDN-1 to IDN-10). What it sets:

  | Area | Setting |
  |---|---|
  | Clients | `ivu-applicant` and `ivu-staff`: public, authorization code with PKCE S256, one exact redirect URI each (`${IVU_WEB_BASE_URL}/applicant/auth/callback`, `.../staff/auth/callback`), no implicit or password grant. Back-channel logout to `${IVU_API_BASE_URL}/v1/auth/backchannel-logout` with the session id required (the API on the host, reached through `host.docker.internal`; Compose maps it on Linux with `extra_hosts`). `ivu-worker`: confidential, client credentials only. `ivu-api-identity-admin`: confidential, client credentials only, realm-management `manage-users` (needed to end sessions on offboarding and send enrolment links; it can change any user of the realm, so its secret is never an API setting). Keycloak generates the two client secrets on import: read them in the admin console (Clients > Credentials). `ivu-openfga-api`, `ivu-openfga-sync`, `ivu-openfga-deploy` (Milestone 1 task 5): confidential, client credentials only, secrets from `.env` (`OPENFGA_*_CLIENT_SECRET`), 30-minute tokens (the OpenFGA SDK renews 5 to 10 minutes before expiry) with only the audience `openfga`, so the IVU API refuses them (see "OpenFGA" below) |
  | Tokens | 5-minute access tokens with header `typ: at+jwt` (RFC 9068); refresh tokens rotate. Person tokens get audience `ivu-api`, worker tokens `ivu-api-service` (audience mappers). Only the `basic` and `acr` scopes (plus `amr`): `sub`, `sid`, `auth_time`, `acr`, `amr`, no roles or names (tokens carry identity only, 03-data-model 4.2). Each `amr` reference has a max age of 36000 s (`default.reference.maxAge`, equal to `ssoSessionMaxLifespan`; checked by `apps/api/src/platform/auth/realm-amr.spec.ts`): without one, Keycloak drops a method from `amr` as soon as a token is issued a second after it ran (and on every refresh), and the API then sees a staff sign-in as password-only. `amr` then lists the methods used in the session; step-up freshness comes from `auth_time`. The applicant client (`ivu-applicant`) also has the `email` scope, so its tokens carry `email` and `email_verified`: self-registration (`POST /v1/registrations`, Milestone 1 task 2) takes the email only from these verified claims (IDN-3). Staff tokens carry no email |
  | Sign-in levels | `acr` `pwd` (level 1: password) and `mfa` (level 2: second factor, asked again on every sign-in that requests it). `ivu-staff` requires `mfa` on every sign-in. Holders of realm role `ivu-mfa-phishing-resistant` (HQ privileged roles) must use a security key or passkey (WebAuthn, `amr` `hwk`); everyone else a one-time code (`amr` `otp`). The role is a login policy only and is never put in tokens |
  | MFA roles | Realm roles `ivu-mfa-required` and `ivu-mfa-phishing-resistant` (which includes the first) are login policy only, never in tokens. Their holders do a second factor on **every** sign-in, even when only `pwd` is requested: a security key or passkey for `ivu-mfa-phishing-resistant`, a one-time code otherwise |
  | Enrolment | A second factor is **never** enrolled during sign-in: each factor runs only when the credential already exists ("Condition - user configured"), otherwise the sign-in is refused ("Deny access", which also counts towards the brute-force lockout). The `userSetupAllowed` flag alone does not stop Keycloak 26 from offering setup, so the flows do not rely on it. Enrolment is only through an admin-sent action link (`execute-actions-email` with `CONFIGURE_TOTP` or `webauthn-register`, valid 1 hour) after the identity checks of the invitation (task 12). Through `kc_action`, `CONFIGURE_TOTP` and `webauthn-register` need a sign-in within the last 60 s (`max_auth_age`); MFA-role holders can only reach them after passing their existing factor. The account console is disabled and the default role holds no account roles, so there is no self-service "Signing in" page. Self-service actions not in the design are off (passwordless WebAuthn, recovery codes, delete credential, delete account, update email) |
  | Registration | Allowed only through `ivu-applicant` (refused for every other client by the registration flow); email is the username and must be verified; never grants a role. "Email already exists" is replaced by a generic message (`localizationTexts`, IDN-8). reCAPTCHA is in the flow but DISABLED locally (needs Google keys). Keycloak has no registration rate limit. CAPTCHA keys and the rate limit move to Milestone 1 (owner decision, 2026-12-18) |
  | Linking | First login through an outside identity provider creates a user only when no user has the same email, otherwise it is refused: accounts are never linked by email. No identity providers exist yet |
  | User profile | Keycloak 26.8.3's default attributes (username, email, first and last name) plus `ivu_person_id`: a lower-case UUID that only administrators may see or change, never the user, and never in tokens. Staff provisioning (Milestone 1 task 3) sets it to the IVU person id when it creates the Keycloak user of administrator-created staff, and finds that user again only by this attribute, never by email. Other custom attributes are still dropped (unmanaged attributes stay disabled) |
  | Password grant | Refused for every client: the realm's direct-grant flow only denies, and all clients, including the built-in `admin-cli`, `account`, `account-console`, `broker` and `security-admin-console`, are imported with the password grant off |
  | Protection | Brute-force detection: 5 failures, then a temporary lockout growing from 60 s to at most 15 minutes, never permanent. Login events kept 7 days; admin events on (without representation details, which may hold personal data) |

  **Enrolment check** (run after changing the flows; last run 2026-12-17 on 26.8.3, all as expected): with fake users, wait a few seconds between attempts (or the quick-login lockout hides the result):
  1. Users with `ivu-mfa-required` or `ivu-mfa-phishing-resistant` and only a password: sign-in through `ivu-applicant` or `ivu-staff`, with or without `kc_action=CONFIGURE_TOTP` / `kc_action=webauthn-register`, ends with "This sign-in cannot be completed" and **never** shows a setup page.
  2. A no-role user signs in with a password, then gets `ivu-mfa-required`: after 60 s, `kc_action` on that session is refused; after "end all sessions" (task-12 rule) it is refused at once.
  3. A password grant (`grant_type=password`) is refused for every client, also after switching the grant on for one client.
  4. Registering an email that already exists shows the generic message, never "already exists".
  5. The account console answers "Client disabled".
  6. A staff user with an enrolled one-time code gets `acr mfa`, `amr` [`pwd`, `otp`], and a refreshed token keeps both.

  The only imported user is the service account of `ivu-api-identity-admin`. To try a sign-in locally, create a fake user (for example `applicant.one@example.com`) in the admin console. There is no mail server yet, so set "Email verified" by hand.
- An existing realm is never overwritten on start. To re-import after editing the file, run `pnpm dev:reset`.

### OpenFGA

Per-method limits (Milestone 1 task 5; threat model FGA-1). OpenFGA authenticates every call with an OIDC token from Keycloak (issuer read through `keycloak:8080`, tokens accepted with the host-side issuer `http://localhost:8180/realms/ivu`, audience `openfga`) and authorizes it with its experimental access control: an access-control store holds which client may call which methods on the IVU store (`apps/api/src/platform/authz/model/access-control-model.fga`).

| Client (realm `ivu`) | Held by | OpenFGA role on the IVU store | Methods |
|---|---|---|---|
| `ivu-openfga-api` | API (`OPENFGA_API_CLIENT_SECRET`) | `reader` | Check, ListObjects, Read, read models |
| `ivu-openfga-sync` | worker (`OPENFGA_SYNC_CLIENT_SECRET`) | `reader`, `writer` | the above plus Write of tuples |
| `ivu-openfga-deploy` | model deployment, CI (`OPENFGA_DEPLOY_CLIENT_SECRET`) | `model_writer` | WriteAuthorizationModel, read models |

No client is admin: with access control on, nobody can create or delete stores or change these grants. The API and the worker check at startup that OpenFGA refuses them what they must not do (the API: Write and model writes; the worker: model writes) and stop otherwise.

First setup (and again after `pnpm dev:reset`, with the OpenFGA ids in `.env` emptied first):

1. `pnpm dev:openfga-bootstrap`: starts PostgreSQL, Keycloak and the bootstrap server (access control off), builds the API, runs `pnpm --filter @ivu/api authz:bootstrap` (signed in as `ivu-openfga-deploy`) and stops the bootstrap server again. The command creates the access-control store and model and the IVU store when their ids are empty, and makes the access-control tuples exactly the grants above (it deletes every other one). It prints `OPENFGA_ACCESS_CONTROL_STORE_ID`, `OPENFGA_ACCESS_CONTROL_MODEL_ID` and `OPENFGA_STORE_ID`: copy them into `.env`.
2. `pnpm dev:up`.
3. `pnpm --filter @ivu/api authz:deploy-model` and copy the printed `OPENFGA_AUTHORIZATION_MODEL_ID` into `.env`.

Running the bootstrap again with the ids set is safe: it only restores the grants. The client secrets come from `.env` into the realm on import; after changing one, run `pnpm dev:reset`.

### AWS emulator

[Floci](https://github.com/floci-io/floci) (MIT licence, no account or auth token) emulates S3, SNS and SQS on port 4566. It is **chosen** (owner decision, 2026-12-17) instead of LocalStack, whose current releases need an account and an auth token and whose free plan is meant for non-commercial use (decision log, 2026-12-17; milestone Q-6). Data survives restarts (`hybrid` storage in a volume). It is a core service, not behind a profile, because the outbox work (task 10) needs it in every local run.

Provenance: the image is published by the Floci project (`floci-io` GitHub organization) on Docker Hub as `floci/floci`. The pinned digest is signed: `cosign verify` (cosign v3.0.2, Sigstore keyless) passed on 2026-12-17 with certificate identity `https://github.com/floci-io/floci/.github/workflows/release.yml@refs/tags/2.7.0` and issuer `https://token.actions.githubusercontent.com`, so it was built and signed by the project's own release workflow for tag 2.7.0. Re-check after every image update:

```bash
cosign verify \
  --certificate-identity 'https://github.com/floci-io/floci/.github/workflows/release.yml@refs/tags/<version>' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  floci/floci@sha256:<digest>
```

`aws-emulator/init/ready.d/01-resources.sh` runs on every start and creates, if missing:

| Resource | Name |
|---|---|
| S3 bucket of uploaded files (private, versioned; public access blocked on every start; CORS lets the web origin `http://localhost:3100`, or `IVU_FILES_CORS_ORIGIN`, send presigned POST uploads; Milestone 1 task 6) | `ivu-local-files` |
| SNS topic (**placeholder**, task 10 may change it) | `ivu-local-domain-events` |
| SQS queue, subscribed to the topic with raw delivery (**placeholder**, task 10 may change it) | `ivu-local-domain-events` |
| SQS dead-letter queue after 5 receives (**placeholder**) | `ivu-local-domain-events-dlq` |

The audit anchor bucket (S3 Object Lock, D12) is left for later, with the audit anchors themselves.

Floci checks a presigned POST's policy (key, content type, `content-length-range`) but not its signature, and does not verify `x-amz-checksum-*` values; the API's own checks (size, SHA-256, magic bytes, malware scan) never rely on either. The local malware scanner is the fake (`MALWARE_SCANNER=local-fake`), which flags the EICAR test string.

The script uses only the standard AWS CLI, so switching to another emulator (LocalStack or Moto) means changing the image and health check in `aws-emulator/compose.yaml`.

From the host, any non-empty credentials work:

```bash
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_DEFAULT_REGION=us-east-1
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
aws s3 ls
aws sqs list-queues
```

Queue URLs use the Compose host name (`http://aws-emulator:4566/...`). The AWS CLI on the host works with them because it sends every request to the configured endpoint; that the API's AWS SDK client behaves the same is **not verified yet** (task 10 checks it).

### Mail sink

Mailpit catches every email the worker sends with `EMAIL_PROVIDER=local-sink` (the default outside production): open `http://localhost:8025` to read them. The worker posts each message to Mailpit's send API (`EMAIL_LOCAL_SINK_URL`, default `http://localhost:8025`); nothing leaves the machine. Messages are kept in the container's `/tmp` only (newest 500) and are gone after a restart. The worker refuses `local-sink` in production, and Amazon SES replaces it in AWS (Milestone 1 wave 7).

## Security rules

- Ports on `127.0.0.1` only. Never change a mapping to `0.0.0.0` or drop the address.
- No secrets in `docker/`: every credential comes from the git-ignored `.env`; `.env.example` holds obviously fake values. Local credentials are never reused in any AWS environment.
- Containers run as non-root users: `postgres` (999), `valkey` (999), Keycloak (1000), OpenFGA (65532), Floci (1001), Mailpit (65534). No container mounts the Docker socket.
- PostgreSQL: no `trust` authentication (Unix socket logins use `peer`, TCP logins need a password), and the superuser cannot log in over TCP. Valkey has no default user.
- Images pinned by tag and digest; the PostgreSQL extension packages are pinned by version.

## Adding a service

1. Create `docker/<service>/compose.yaml` with the service, its own config and init files in the same folder, an image pinned by tag and digest, a `healthcheck`, ports as `'127.0.0.1:${<SERVICE>_PORT:-<default>}:<container port>'`, and credentials only as `${VAR:?set VAR in .env}`.
2. Add `- path: <service>/compose.yaml` to `include:` in `docker/compose.yaml`.
3. Add every new variable to `.env.example` with a fake value and a comment.
4. An optional service gets `profiles: ['<name>']` and is started with `docker compose --env-file .env -f docker/compose.yaml --profile <name> up -d`.
5. Update the tables in this file.
