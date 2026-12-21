import * as z from 'zod';

// Money in every contract (database design D5; Milestone 1 rule "Contract
// first" and "Money"): an integer number of minor units (cents, paisa,
// fils) sent as a string of digits, plus an ISO 4217 currency code. Never a
// JSON number: a number loses precision past 2^53 and invites fractions, so
// `12.50`, `1250` (a number), `1e3` and `"12.5"` are all refused.

/**
 * Minor units as a string: an optional minus and at most 18 digits, no
 * leading zeros, no fraction, no exponent and no spaces.
 */
export const MinorUnitsSchema = z
  .string()
  .regex(/^(?:0|-?[1-9][0-9]{0,17})$/, 'an integer number of minor units, as a string');

/** An ISO 4217 alphabetic currency code, for example `PKR`. */
export const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);

/** An amount of money: minor units and their currency. */
export const MoneySchema = z.strictObject({
  amountMinor: MinorUnitsSchema,
  currency: CurrencyCodeSchema,
});

/** An amount of money. */
export type Money = z.infer<typeof MoneySchema>;
