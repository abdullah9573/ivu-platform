// RFC 8785 JSON Canonicalization Scheme (database design D12): plain audit
// `details` are stored and hashed as these exact bytes, so the same value
// always gives the same hash. Implemented here (a few lines) instead of
// adding a dependency: keys are sorted by UTF-16 code units (JavaScript's
// default string order), and numbers and strings use the ECMAScript
// serialization that RFC 8785 adopts (JSON.stringify).

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export class CanonicalJsonError extends Error {
  override readonly name = 'CanonicalJsonError';
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function canonicalString(value: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new CanonicalJsonError('strings must be well-formed Unicode');
  }
  return JSON.stringify(value);
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError('numbers must be finite');
      return JSON.stringify(value);
    case 'string':
      return canonicalString(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(serialize).join(',')}]`;
      if (Object.getPrototypeOf(value) !== Object.prototype) {
        throw new CanonicalJsonError('only plain objects, arrays and scalars are JSON');
      }
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      return `{${entries.map(([key, item]) => `${canonicalString(key)}:${serialize(item)}`).join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`${typeof value} is not a JSON value`);
  }
}

/** The RFC 8785 canonical text of a JSON value. Throws on anything else. */
export function canonicalJson(value: unknown): string {
  return serialize(value);
}

/** The canonical UTF-8 bytes, as stored in `audit.events.details`. */
export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}
