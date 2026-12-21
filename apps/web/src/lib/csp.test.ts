import { contentSecurityPolicy, originOf } from './csp';

const directives = (policy: string) =>
  new Map(
    policy
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name = '', ...values] = part.split(/\s+/);
        return [name, values] as const;
      }),
  );

describe('the Content Security Policy (task 37)', () => {
  const production = contentSecurityPolicy({
    nonce: 'bm9uY2U',
    dev: false,
    apiOrigin: 'https://api.example.com',
    keycloakOrigin: 'https://id.example.com',
  });
  const policy = directives(production);

  it('runs only scripts carrying this response nonce, never inline or eval', () => {
    expect(policy.get('script-src')).toEqual(["'self'", "'nonce-bm9uY2U'", "'strict-dynamic'"]);
    expect(production).not.toContain('unsafe-eval');
    expect(policy.get('script-src')).not.toContain("'unsafe-inline'");
  });

  it('talks only to the app, the API and Keycloak', () => {
    expect(policy.get('connect-src')).toEqual([
      "'self'",
      'https://api.example.com',
      'https://id.example.com',
    ]);
    expect(policy.get('form-action')).toEqual(["'self'", 'https://id.example.com']);
  });

  it('lets the browser send document bytes only to the configured upload origin (task 40)', () => {
    const withUploads = directives(
      contentSecurityPolicy({
        nonce: 'bm9uY2U',
        dev: false,
        apiOrigin: 'https://api.example.com',
        keycloakOrigin: 'https://id.example.com',
        uploadOrigin: 'https://files.example.com',
      }),
    );
    expect(withUploads.get('connect-src')).toContain('https://files.example.com');
    // A presigned POST is sent with fetch, never as a form, so form-action stays as it was.
    expect(withUploads.get('form-action')).toEqual(["'self'", 'https://id.example.com']);
  });

  it('cannot be framed, load plugins or change the base URL', () => {
    expect(policy.get('frame-ancestors')).toEqual(["'none'"]);
    expect(policy.get('object-src')).toEqual(["'none'"]);
    expect(policy.get('base-uri')).toEqual(["'self'"]);
    expect(policy.get('default-src')).toEqual(["'self'"]);
    expect(policy.get('font-src')).toEqual(["'self'"]);
  });

  it('allows eval only on the development server, for React debugging', () => {
    const dev = directives(
      contentSecurityPolicy({
        nonce: 'bm9uY2U',
        dev: true,
        apiOrigin: undefined,
        keycloakOrigin: undefined,
      }),
    );
    expect(dev.get('script-src')).toContain("'unsafe-eval'");
    expect(dev.get('connect-src')).toEqual(["'self'"]);
  });

  it('accepts only an https origin, or http on this machine, from the settings', () => {
    expect(originOf('http://api.example.com')).toBeUndefined();
    expect(originOf('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(originOf('https://api.example.com/base')).toBe('https://api.example.com');
    expect(originOf('http://localhost:3000')).toBe('http://localhost:3000');
    expect(originOf("https://x.example.com; script-src 'unsafe-inline'")).toBeUndefined();
    expect(originOf('javascript:alert(1)')).toBeUndefined();
    expect(originOf('')).toBeUndefined();
    expect(originOf(undefined)).toBeUndefined();
  });
});
