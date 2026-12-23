import { createHash } from 'node:crypto';
import { LocalKeyStore } from '../../../../platform/key-store/testing/local-key-store.js';
import { identityIndexInput, normalizeIdentityName } from './identity-index.js';

// The identity HMAC input (Milestone 1 task 25; D14 "Keyed hashes, not
// plain hashes"; threat model PG-10). Every name and date here is fake.

describe('identity HMAC input (M1-25, D14)', () => {
  const base = { givenName: 'Alex', familyName: 'Example', birthDate: '1990-04-01' };

  it('gives one input however the same name is typed', () => {
    const variants = [
      { givenName: 'alex', familyName: 'EXAMPLE' },
      { givenName: '  Alex ', familyName: 'Example  ' },
      { givenName: 'Álex', familyName: 'Exámple' },
      { givenName: 'Ａｌｅｘ', familyName: 'Example' },
    ];
    const expected = identityIndexInput(base);
    for (const names of variants) {
      expect(identityIndexInput({ ...base, ...names })).toBe(expected);
    }
    expect(normalizeIdentityName("Mary-Anne  O'Example")).toBe('mary anne o example');
  });

  it('separates the parts, so moving a word between names changes the input', () => {
    expect(
      identityIndexInput({ ...base, givenName: 'Alex Example', familyName: 'Sample' }),
    ).not.toBe(identityIndexInput({ ...base, givenName: 'Alex', familyName: 'Example Sample' }));
  });

  it('differs for another birth date', () => {
    expect(identityIndexInput({ ...base, birthDate: '1990-04-02' })).not.toBe(
      identityIndexInput(base),
    );
  });

  it('gives no input for a missing name or a date that does not exist', () => {
    expect(identityIndexInput({ ...base, givenName: ' - ' })).toBeUndefined();
    expect(identityIndexInput({ ...base, familyName: '' })).toBeUndefined();
    expect(identityIndexInput({ ...base, birthDate: '1990-02-30' })).toBeUndefined();
    expect(identityIndexInput({ ...base, birthDate: '01/04/1990' })).toBeUndefined();
  });

  it('is hashed with a key, never as a plain hash that enumeration could reverse', async () => {
    const input = identityIndexInput(base)!;
    const first = await new LocalKeyStore({ nodeEnv: 'test' }).blindIndex('identity', input);
    const other = await new LocalKeyStore({ nodeEnv: 'test' }).blindIndex('identity', input);
    const plain = createHash('sha256').update(input).digest();

    expect(first.hmac).toHaveLength(32);
    expect(first.keyVersion).toBeGreaterThanOrEqual(1);
    expect(first.hmac.equals(plain)).toBe(false);
    // Another key gives another HMAC: the value says nothing without the key.
    expect(first.hmac.equals(other.hmac)).toBe(false);
    // The identity purpose never equals the email index of the same text.
    const email = await new LocalKeyStore({ nodeEnv: 'test' }).blindIndex('email', input);
    expect(first.hmac.equals(email.hmac)).toBe(false);
  });
});
