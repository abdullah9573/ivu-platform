import type { RedisOptions } from 'bullmq';

// Connection to Valkey for BullMQ (architecture: ElastiCache for Valkey +
// BullMQ). Each service logs in as its own ACL user (threat model VK-1;
// docker/valkey/start.sh): the worker's user may touch only `bull:*` keys,
// which is BullMQ's default prefix, so every queue and every fairness key
// below stays under it.

/** BullMQ's default key prefix, the only one the worker ACL user may use. */
export const BULL_PREFIX = 'bull';

/** Where and as whom to reach Valkey. */
export interface ValkeySettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** TLS to ElastiCache in AWS; off only for local containers. */
  readonly tls: boolean;
}

/**
 * BullMQ connection options. `maxRetriesPerRequest: null` is what BullMQ
 * requires for workers: a lost connection waits instead of failing jobs.
 */
export function bullConnection(settings: ValkeySettings): RedisOptions {
  return {
    host: settings.host,
    port: settings.port,
    username: settings.username,
    password: settings.password,
    maxRetriesPerRequest: null,
    ...(settings.tls ? { tls: {} } : {}),
  };
}
