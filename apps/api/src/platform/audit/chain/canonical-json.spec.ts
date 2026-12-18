import { canonicalJson, CanonicalJsonError } from './canonical-json.js';

// RFC 8785 (JSON Canonicalization Scheme): keys sorted by UTF-16 code
// units, no whitespace, ECMAScript number and string serialization.

describe('canonicalJson (RFC 8785)', () => {
  it('sorts object keys by UTF-16 code units, at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: null }, A: 'x' })).toBe(
      '{"A":"x","a":{"c":null,"d":true},"b":1}',
    );
  });

  it('serializes numbers the ECMAScript way', () => {
    expect(canonicalJson([1e21, 0.1, -0, 1.5e-7, 100])).toBe('[1e+21,0.1,0,1.5e-7,100]');
  });

  it('escapes strings like JSON.stringify and keeps non-ASCII as is', () => {
    expect(canonicalJson({ s: 'a"\\\n\u0001é' })).toBe('{"s":"a\\"\\\\\\n\\u0001é"}');
  });

  it('gives the same bytes whatever the key insertion order', () => {
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a lone surrogate', '\ud800'],
    ['undefined', undefined],
    ['a function', () => 1],
    ['a bigint', 1n],
    ['a date', new Date(0)],
  ])('refuses %s', (_label, value) => {
    expect(() => canonicalJson({ value })).toThrow(CanonicalJsonError);
  });
});
