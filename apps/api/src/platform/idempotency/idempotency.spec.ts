import { IdempotencyError, idempotencyRequestHash, parseIdempotencyKey } from './idempotency.js';

describe('idempotency request rules (SRS §19, OBX-5)', () => {
  it('hashes the same request to the same 32 bytes whatever the key order or spacing', () => {
    const a = idempotencyRequestHash({
      method: 'POST',
      route: '/v1/tenants',
      body: { b: 1, a: 'x' },
    });
    const b = idempotencyRequestHash({
      method: 'POST',
      route: '/v1/tenants',
      body: JSON.parse('{ "a" : "x", "b" : 1 }'),
    });
    expect(a).toHaveLength(32);
    expect(a.equals(b)).toBe(true);
  });

  it('gives another hash for another body, method, route, path parameter or query (B1)', () => {
    const base = { method: 'POST', route: '/v1/tenants', body: { a: 1 } };
    const hash = idempotencyRequestHash(base);
    for (const changed of [
      { ...base, body: { a: 2 } },
      { ...base, method: 'PUT' },
      { ...base, route: '/v1/other' },
      { ...base, body: undefined },
      { ...base, params: { id: 'a' } },
      { ...base, query: { mode: 'x' } },
    ]) {
      expect(idempotencyRequestHash(changed).equals(hash)).toBe(false);
    }
  });

  it('accepts opaque keys of 8 to 128 safe characters and refuses anything else', () => {
    expect(parseIdempotencyKey('019b2a00-0000-7000-8000-000000000001')).toBe(
      '019b2a00-0000-7000-8000-000000000001',
    );
    for (const bad of [
      'short',
      'has space key',
      'someone@example.com',
      'x'.repeat(129),
      undefined,
      42,
    ]) {
      expect(() => parseIdempotencyKey(bad)).toThrow(IdempotencyError);
    }
  });
});
