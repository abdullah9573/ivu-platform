import { describe, expect, it } from 'vitest';
import { countryChoices } from './countries';

describe('country choices (REG-01)', () => {
  const general = [
    { value: 'PK', label: 'Pakistan' },
    { value: 'ZZ', label: 'Another country' },
  ];

  it("puts the programme's own market first, and never twice", () => {
    expect(countryChoices('XD', general).map((c) => c.value)).toEqual(['XD', 'PK', 'ZZ']);
    expect(countryChoices('PK', general).map((c) => c.value)).toEqual(['PK', 'ZZ']);
    expect(countryChoices('ZZ', general).map((c) => c.value)).toEqual(['ZZ', 'PK']);
  });

  it('ignores a market that is not a country code', () => {
    expect(countryChoices('x1', general)).toEqual(general);
  });
});
