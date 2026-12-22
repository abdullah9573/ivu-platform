// The port that reads a domain's TXT records (Milestone 1 task 21; FMS-07
// "authorized domains"). The API asks for the verification record before
// it marks a domain verified; the answer decides nothing else. The real
// adapter asks DNS; tests pass their own answers.

/** Thrown when the lookup itself fails (timeout, server failure); the route answers 503. */
export class DomainLookupError extends Error {
  override readonly name = 'DomainLookupError';
  /** The fixed problem code. */
  readonly code = 'franchise.domain_lookup_failed';
}

/** Reads TXT records. */
export interface DomainVerifier {
  /**
   * The TXT records at `name`, each as its character strings; an empty
   * list when the name has none or does not exist. Throws
   * DomainLookupError when the lookup fails.
   */
  txtRecords(name: string): Promise<readonly (readonly string[])[]>;
}
