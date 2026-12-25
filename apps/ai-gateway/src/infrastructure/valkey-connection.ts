import { Redis } from 'ioredis';
import type { GatewayConfig } from '../config/config.js';

// The gateway's one Valkey connection (ElastiCache for Valkey in AWS), as
// its own ACL user, which may touch only `ivu:aigw:*` keys with the few
// commands it uses (docker/valkey/start.sh; threat model VK-1). Commands
// are short and bounded and never queue while disconnected; their failures
// make the quota and idempotency checks refuse the call (fail closed).

const COMMAND_TIMEOUT_MS = 500;

/** A lazily connected Valkey client shared by the quota counter and the idempotency store. */
export class ValkeyConnection {
  private readonly client: Redis;
  private connecting: Promise<void> | undefined;

  constructor(config: GatewayConfig) {
    this.client = new Redis({
      host: config.VALKEY_HOST,
      port: config.VALKEY_PORT,
      username: config.VALKEY_AI_GATEWAY_USERNAME,
      password: config.VALKEY_AI_GATEWAY_PASSWORD,
      ...(config.VALKEY_TLS ? { tls: {} } : {}),
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: COMMAND_TIMEOUT_MS,
      connectTimeout: 2_000,
    });
    // Errors surface on the commands; without a listener ioredis would also
    // print every reconnect error as unhandled.
    this.client.on('error', () => undefined);
  }

  /** The connected client; one connection attempt at a time, retried by the next call. */
  async ready(): Promise<Redis> {
    if (this.client.status === 'wait' || this.client.status === 'end') {
      this.connecting ??= this.client.connect().finally(() => {
        this.connecting = undefined;
      });
      await this.connecting;
    }
    return this.client;
  }

  /** Closes the connection (application shutdown). */
  async close(): Promise<void> {
    if (this.client.status === 'ready') await this.client.quit();
    else this.client.disconnect();
  }
}
