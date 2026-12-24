// The CORS origin rules of CORS_ALLOWED_ORIGINS (owner decision 2026-12-19;
// threat model API-8).

/**
 * True for a host only a developer's own machine (or nothing) serves:
 * localhost and *.localhost, 127.0.0.0/8, 0.0.0.0, the IPv6 loopback and
 * unspecified addresses, and IPv4-mapped loopback (task 14 review N1).
 */
export function isLoopbackHost(hostname: string): boolean {
  // A fully qualified name may end in one dot (`localhost.`): the same host (R2-N1).
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '0.0.0.0') return true;
  if (host === '[::1]' || host === '[::]') return true;
  // URL keeps IPv4-mapped and IPv4-compatible addresses in hex form:
  // [::ffff:7f00:1] and [::7f00:1] (R2-N1).
  return /^\[::(?:ffff:)?(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0:0)\]$/.test(
    host,
  );
}

/**
 * Why a CORS origin is not allowed, or undefined when it is (owner decision
 * 2026-12-19): an exact `scheme://host[:port]` with nothing after it, http
 * or https; never `*` or `null`; production allows only https and no
 * loopback host.
 */
export function corsOriginProblem(origin: string, nodeEnv: string): string | undefined {
  const url = URL.parse(origin);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return 'each origin must be an http or https origin';
  }
  // Host names and IP literals only: never a wildcard or other pattern.
  if (!/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/.test(url.hostname)) {
    return 'each origin must name one host: no wildcard or pattern';
  }
  if (url.origin !== origin) {
    return 'each origin must be exactly scheme://host[:port], lower case, without a path or a trailing slash';
  }
  if (nodeEnv === 'production' && url.protocol !== 'https:') {
    return 'each origin must use https in production';
  }
  if (nodeEnv === 'production' && isLoopbackHost(url.hostname)) {
    return 'a localhost origin is not allowed in production';
  }
  return undefined;
}
