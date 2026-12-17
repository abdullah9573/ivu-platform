# Local development stack

Docker Compose services for **local development only** (ADR-009 in `docs/architecture/01-tech-stack-and-architecture.md`). Staging and production run on AWS (ECS, Aurora, ElastiCache, S3, SNS/SQS), defined in `infra/`, never with Compose.

## Start and stop

Needs Docker with Compose v2 (`docker compose`) and `bash`. Run from the repository root:

```bash
cp .env.example .env   # once; local-only fake values, git-ignored, never commit it
pnpm dev:up            # build and start every service, wait until all are healthy
pnpm dev:logs          # follow all logs; or name services: pnpm dev:logs keycloak openfga
pnpm dev:down          # stop and remove the containers; data volumes are kept
pnpm dev:reset         # remove containers AND all data volumes (asks to type "yes")
pnpm dev:reset --yes   # the same without the prompt (scripts, CI)
```

`pnpm dev:up` fails if `.env` is missing. It waits up to 300 seconds; to change that, set the shell variable `DEV_STACK_WAIT_TIMEOUT` (seconds) when running it, for example `DEV_STACK_WAIT_TIMEOUT=600 pnpm dev:up` (it is not read from `.env`). The scripts live in `scripts/dev-stack.sh`.

## Services and ports

Every port is published on `127.0.0.1` only. Inside the Compose network, services reach each other by service name (`postgres:5432`, `valkey:6379`, `keycloak:8080`, `openfga:8080`, `aws-emulator:4566`). Host ports can be changed in `.env`.

| Service | Image | Host address | What it is for |
|---|---|---|---|
| `postgres` | built from `postgres/Dockerfile` (PostgreSQL 18.7) | `127.0.0.1:5432` | Databases `$IVU_APP_DB` (app, default `ivu`), `keycloak`, `openfga`. Extensions in the app database: `vector`, `btree_gist`, `pg_partman` (schema `partman`) |
| `valkey` | `valkey/valkey:9.1.5-trixie` | `127.0.0.1:6379` | Cache and BullMQ queues (ElastiCache for Valkey in AWS). Per-service ACL users, default user off (see "Valkey" below); `noeviction`; append-only file on |
| `keycloak` | `quay.io/keycloak/keycloak:26.8.3` | `http://localhost:8180` | Identity (OIDC). Realm `ivu` imported from `keycloak/realm-ivu.json`; admin console at `/admin` with `KEYCLOAK_ADMIN_*` |
| `openfga-migrate` | `openfga/openfga:v1.23.1` | — | One-shot: creates or upgrades OpenFGA's tables in the `openfga` database, then exits |
| `openfga` | `openfga/openfga:v1.23.1` | HTTP `127.0.0.1:8090`, gRPC `127.0.0.1:8091` | Authorization. Every call needs `Authorization: Bearer $OPENFGA_PRESHARED_KEY`; playground off |
| `aws-emulator` | `floci/floci:2.7.0-compat` | `http://localhost:4566` | Emulated S3, SNS and SQS (see "AWS emulator" below) |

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
- Init scripts run only when the data volume is empty. After changing them, run `pnpm dev:reset`.

Connect from the host: `psql "postgresql://app_migrator@127.0.0.1:5432/ivu"` (database name from `IVU_APP_DB`, password from `.env`).

There is no connection pooler yet: Milestone 0 task 8 adds one (PgBouncer) for the D21 pinning and context-leak tests.

### Valkey

The `default` user is off. `valkey/start.sh` renders an ACL file from `.env` onto a tmpfs at start (passwords stored as SHA-256 hashes, never on the command line or on disk):

| User | Keys and channels | Commands |
|---|---|---|
| `api` | `ivu:api:*` | All except `@admin` and `@dangerous`, plus `INFO`, `CLIENT SETNAME/GETNAME/INFO` |
| `worker` | `bull:*` (BullMQ's default prefix) | All except `@admin` and `@dangerous`, plus what BullMQ needs: `INFO` (version and `maxmemory-policy` checks), `CLIENT SETNAME/GETNAME/LIST/INFO` (connection names, worker discovery). Lua scripts (`EVAL`/`EVALSHA`), blocking and stream commands are in the allowed categories |
| `health` | none | `PING` only (container health check) |

Connect: `REDISCLI_AUTH=<password> valkey-cli -h 127.0.0.1 --user api`.

### Keycloak

- Dev mode (`start-dev`) over plain HTTP on `127.0.0.1`. Token issuer: `http://localhost:8180/realms/ivu`; discovery: `http://localhost:8180/realms/ivu/.well-known/openid-configuration`.
- `realm-ivu.json` holds only the realm settings and one public client placeholder, `ivu-web` (authorization code flow with PKCE S256, redirect URIs from `IVU_WEB_BASE_URL` through a `${...}` placeholder). Its wildcard redirect URIs (`<base>/*`) are temporary: task 11 replaces them with exact callback URLs. No users. Roles, MFA flows and fake test users come with Milestone 0 task 11.
- An existing realm is never overwritten on start. To re-import after editing the file, run `pnpm dev:reset`.

### AWS emulator

[Floci](https://github.com/floci-io/floci) (MIT licence, no account or auth token) emulates S3, SNS and SQS on port 4566. It is **chosen** (owner decision, 2026-12-17) instead of LocalStack, whose current releases need an account and an auth token and whose free plan is meant for non-commercial use (decision log, 2026-12-17; owner decision pending, milestone Q-6). Data survives restarts (`hybrid` storage in a volume). It is a core service, not behind a profile, because the outbox work (task 10) needs it in every local run.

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
| S3 bucket (private, versioned; public access blocked on every start) | `ivu-local-files` |
| SNS topic (**placeholder**, task 10 may change it) | `ivu-local-domain-events` |
| SQS queue, subscribed to the topic with raw delivery (**placeholder**, task 10 may change it) | `ivu-local-domain-events` |
| SQS dead-letter queue after 5 receives (**placeholder**) | `ivu-local-domain-events-dlq` |

The audit anchor bucket (S3 Object Lock, D12) is left for later, with the audit anchors themselves.

The script uses only the standard AWS CLI, so switching to another emulator (LocalStack or Moto) means changing the image and health check in `aws-emulator/compose.yaml`.

From the host, any non-empty credentials work:

```bash
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_DEFAULT_REGION=us-east-1
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
aws s3 ls
aws sqs list-queues
```

Queue URLs use the Compose host name (`http://aws-emulator:4566/...`). The AWS CLI on the host works with them because it sends every request to the configured endpoint; that the API's AWS SDK client behaves the same is **not verified yet** (task 10 checks it).

## Security rules

- Ports on `127.0.0.1` only. Never change a mapping to `0.0.0.0` or drop the address.
- No secrets in `docker/`: every credential comes from the git-ignored `.env`; `.env.example` holds obviously fake values. Local credentials are never reused in any AWS environment.
- Containers run as non-root users: `postgres` (999), `valkey` (999), Keycloak (1000), OpenFGA (65532), Floci (1001). No container mounts the Docker socket.
- PostgreSQL: no `trust` authentication (Unix socket logins use `peer`, TCP logins need a password), and the superuser cannot log in over TCP. Valkey has no default user.
- Images pinned by tag and digest; the PostgreSQL extension packages are pinned by version.

## Adding a service

1. Create `docker/<service>/compose.yaml` with the service, its own config and init files in the same folder, an image pinned by tag and digest, a `healthcheck`, ports as `'127.0.0.1:${<SERVICE>_PORT:-<default>}:<container port>'`, and credentials only as `${VAR:?set VAR in .env}`.
2. Add `- path: <service>/compose.yaml` to `include:` in `docker/compose.yaml`.
3. Add every new variable to `.env.example` with a fake value and a comment.
4. An optional service gets `profiles: ['<name>']` and is started with `docker compose --env-file .env -f docker/compose.yaml --profile <name> up -d`.
5. Update the tables in this file.
