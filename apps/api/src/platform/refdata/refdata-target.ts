// Guards for writing reference data to the right database (fix rounds 1
// and 2, S3, R2-S1, R2-S2). Planning is the default; writing needs
// --apply, and writing to any host but this machine, or any write in
// production, also needs --target <database>@<host>, typed by the operator
// and equal to the connection URL, so a URL left in the shell from another
// environment never writes to it by accident. The fake fixture rows go only
// to a database on this machine.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Query parameters a sync URL may carry. Anything else is refused: pg reads
 * `host`, `user`, `dbname` and similar parameters from the query string too,
 * so they could point the connection somewhere the URL's host part does not
 * show (R2-S1).
 */
const ALLOWED_PARAMETERS = new Set(['sslmode', 'application_name']);

/** The `<database>@<host>` an apply writes to, from the connection URL. */
export function refdataTargetOf(databaseUrl: string): { database: string; host: string } {
  const url = new URL(databaseUrl);
  return { database: decodeURIComponent(url.pathname.replace(/^\//, '')), host: url.hostname };
}

/** Why the URL itself is refused (an unexpected parameter, no host), or undefined. */
export function connectionUrlProblem(databaseUrl: string): string | undefined {
  const url = new URL(databaseUrl);
  const unexpected = [...url.searchParams.keys()].filter((key) => !ALLOWED_PARAMETERS.has(key));
  if (unexpected.length > 0) {
    return `the connection URL may carry only ${[...ALLOWED_PARAMETERS].join(' and ')} as parameters, not ${unexpected.join(', ')}`;
  }
  if (url.hostname === '') return 'the connection URL names no host';
  return undefined;
}

/** True when the URL points at this machine and carries no other host. */
export function isLocalDatabaseUrl(databaseUrl: string): boolean {
  return (
    connectionUrlProblem(databaseUrl) === undefined &&
    LOCAL_HOSTS.has(refdataTargetOf(databaseUrl).host)
  );
}

/**
 * Why an apply to this URL with this `--target` is refused, or undefined
 * when it may go ahead. A local host outside production needs no target;
 * any other host, and every production write, needs the exact
 * `<database>@<host>` (a tunnel can make a remote database look local).
 */
export function refdataTargetProblem(
  databaseUrl: string,
  target: string | undefined,
  nodeEnv: string,
): string | undefined {
  const problem = connectionUrlProblem(databaseUrl);
  if (problem !== undefined) return problem;
  const { database, host } = refdataTargetOf(databaseUrl);
  const expected = `${database}@${host}`;
  if (target === undefined) {
    if (LOCAL_HOSTS.has(host) && nodeEnv !== 'production') return undefined;
    return `writing to ${host}${nodeEnv === 'production' ? ' in production' : ''} needs --target ${expected} (the database and host the URL names)`;
  }
  if (target !== expected) return `--target ${target} does not match the URL's database and host`;
  return undefined;
}

/**
 * Why the fake fixture rows may not go to this database, or undefined:
 * only to a database on this machine, never with --target (R2-S2). The
 * environment check (development or test) is assertFixturesAllowed().
 */
export function fixturesTargetProblem(
  databaseUrl: string,
  target: string | undefined,
): string | undefined {
  if (target !== undefined) return '--fixtures never goes with --target';
  if (!isLocalDatabaseUrl(databaseUrl)) {
    return '--fixtures writes only to a database on this machine';
  }
  return undefined;
}
