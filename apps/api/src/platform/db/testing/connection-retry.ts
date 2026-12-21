import pg from 'pg';

// Bounded, retried connection opening for integration tests (decision log
// 2026-12-21). Local CI runs the tests in a container that reaches
// Testcontainers PostgreSQL through the Docker host gateway on one busy
// machine. There, a new connection now and then never finishes opening: with
// a 5 s timeout the test failed with "Connection terminated due to connection
// timeout", and without one (raw clients) the test hung until its 60 s
// timeout. Waiting longer does not help a connection that never opens, so
// each attempt is bounded and only a connection that did not open is tried
// again. Nothing was sent on it, so a retry cannot repeat a statement. Any
// other error, and a wait for a free connection of a full pool, is never
// retried: a probe that cannot run stays a failure (the kits fail closed).

/** How long one attempt to open a test connection may take, in milliseconds. */
export const TEST_CONNECTION_TIMEOUT_MS = 10_000;

/** How many times a test connection that did not open is tried in all. */
export const TEST_CONNECTION_ATTEMPTS = 3;

/** pg-pool: a new connection did not open in time (not a full-pool wait). */
const POOL_OPEN_TIMEOUT = 'Connection terminated due to connection timeout';
/** pg Client: the connection did not open in time. */
const CLIENT_OPEN_TIMEOUT = 'timeout expired';

function didNotOpen(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === POOL_OPEN_TIMEOUT || error.message === CLIENT_OPEN_TIMEOUT)
  );
}

/**
 * Opens a single client, trying again when the connection does not open in
 * time. Other errors (a wrong password, a refused role) fail at once.
 */
export async function connectClient(config: pg.ClientConfig): Promise<pg.Client> {
  for (let attempt = 1; ; attempt += 1) {
    const client = new pg.Client({
      ...config,
      connectionTimeoutMillis: TEST_CONNECTION_TIMEOUT_MS,
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (attempt >= TEST_CONNECTION_ATTEMPTS || !didNotOpen(error)) throw error;
    }
  }
}

type ConnectCallback = (
  error: Error | undefined,
  client: pg.PoolClient | undefined,
  done: (release?: unknown) => void,
) => void;

/**
 * Makes a test pool try again when a new connection does not open in time.
 * The pool must have `connectionTimeoutMillis` set to
 * TEST_CONNECTION_TIMEOUT_MS. Covers drizzle (`pool.connect()`) and
 * `pool.query()`, which calls `connect` with a callback.
 */
export function retryConnectionOpening(pool: pg.Pool): void {
  const connectOnce = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const connect = async (): Promise<pg.PoolClient> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await connectOnce();
      } catch (error) {
        if (attempt >= TEST_CONNECTION_ATTEMPTS || !didNotOpen(error)) throw error;
      }
    }
  };
  const patched = (callback?: ConnectCallback): Promise<pg.PoolClient> | undefined => {
    if (callback === undefined) return connect();
    connect().then(
      (client) => callback(undefined, client, (release) => client.release(release as Error)),
      (error: unknown) => callback(error as Error, undefined, () => undefined),
    );
    return undefined;
  };
  pool.connect = patched as typeof pool.connect;
}
