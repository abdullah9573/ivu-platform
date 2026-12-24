import { Redis } from 'ioredis';
import type { ValkeySettings } from '../valkey-connection.js';

// The shared local Valkey (owner decision 2026-12-24) outlives each run, so
// the global setup clears the test keys at the start and the end of a run:
// a run then starts from an empty Valkey, as with a fresh container. Each
// ACL user may touch only its own key prefix (threat model VK-1), so each
// sweep runs as the user that owns the keys; FLUSHDB stays forbidden.

/** Deletes every key matching the pattern that this ACL user may reach. */
export async function deleteValkeyKeys(settings: ValkeySettings, pattern: string): Promise<number> {
  const redis = new Redis({
    host: settings.host,
    port: settings.port,
    username: settings.username,
    password: settings.password,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  let deleted = 0;
  try {
    await redis.connect();
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      if (keys.length > 0) deleted += await redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  } finally {
    redis.disconnect();
  }
  return deleted;
}
