import { Resolver } from 'node:dns/promises';
import { DomainLookupError, type DomainVerifier } from '../domain/domain-verifier.js';

// TXT lookups through the system's DNS resolver (Milestone 1 task 21). DNS
// is a protocol, not an outside company, so there is no fake provider in
// production code; tests pass a DomainVerifier of their own. One attempt
// with a short timeout: the route is interactive and the person may retry.

const NO_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND', 'ENONAME', 'NXDOMAIN']);

/** Options of the DNS adapter. */
export interface DnsDomainVerifierOptions {
  /** Per-query timeout in milliseconds; default 3000. */
  readonly timeoutMs?: number;
}

/** A DomainVerifier over node:dns. */
export class DnsDomainVerifier implements DomainVerifier {
  private readonly resolver: Resolver;

  constructor(options: DnsDomainVerifierOptions = {}) {
    this.resolver = new Resolver({ timeout: options.timeoutMs ?? 3000, tries: 1 });
  }

  async txtRecords(name: string): Promise<readonly (readonly string[])[]> {
    try {
      return await this.resolver.resolveTxt(name);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && NO_RECORD_CODES.has(code)) return [];
      throw new DomainLookupError('the TXT lookup failed', { cause: error });
    }
  }
}
