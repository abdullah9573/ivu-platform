import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { inject } from 'vitest';
import type { ValkeySettings } from '../valkey-connection.js';

// Valkey for integration tests: the same image, pinned by digest, and the
// same ACL start script as the local stack (docker/valkey), so BullMQ is
// tested as the `worker` ACL user that may touch only `bull:*` keys
// (threat model VK-1). Passwords are random per run.

const VALKEY_DIR = fileURLToPath(new URL('../../../../../../docker/valkey', import.meta.url));
/** Must match docker/valkey/compose.yaml (a test compares them). */
export const VALKEY_IMAGE =
  'valkey/valkey:9.1.5-trixie@sha256:92ba8a0e8a8830667bf251bf1784f154bbe9ac3087d80d2c65463ac079f4397e';

export interface StartedValkey {
  readonly container: StartedTestContainer;
  readonly worker: ValkeySettings;
  /** The API's ACL user (keys ivu:api:* only), for the auth-context cache tests (task 13). */
  readonly api: ValkeySettings;
}

function password(): string {
  return `test-only-${randomBytes(16).toString('hex')}`;
}

export async function startValkey(): Promise<StartedValkey> {
  const workerPassword = password();
  const apiPassword = password();
  const container = await new GenericContainer(VALKEY_IMAGE)
    .withUser('999:999')
    .withEnvironment({
      VALKEY_API_PASSWORD: apiPassword,
      VALKEY_WORKER_PASSWORD: workerPassword,
      VALKEY_HEALTH_PASSWORD: password(),
    })
    .withCopyContentToContainer([
      {
        content: await readFile(`${VALKEY_DIR}/start.sh`, 'utf8'),
        target: '/usr/local/bin/ivu-valkey-start.sh',
        mode: 0o555,
      },
    ])
    .withTmpFs({ '/run/valkey': 'rw,uid=999,gid=999,mode=0700' })
    .withEntrypoint(['sh', '/usr/local/bin/ivu-valkey-start.sh'])
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .withStartupTimeout(120_000)
    .start();
  return {
    container,
    worker: {
      host: container.getHost(),
      port: container.getMappedPort(6379),
      username: 'worker',
      password: workerPassword,
      tls: false,
    },
    api: {
      host: container.getHost(),
      port: container.getMappedPort(6379),
      username: 'api',
      password: apiPassword,
      tls: false,
    },
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    valkey: ValkeySettings;
    valkeyApi: ValkeySettings;
  }
}

/** The worker's Valkey settings, provided by the global setup. */
export function valkeyInfo(): ValkeySettings {
  return inject('valkey');
}

/** The API's Valkey settings (ACL user `api`), provided by the global setup. */
export function valkeyApiInfo(): ValkeySettings {
  return inject('valkeyApi');
}
