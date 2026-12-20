import type {
  IdentityRef,
  IdentityStore,
  PersonAccount,
  ServiceAccount,
  ServiceRef,
  SessionRef,
} from '../identity-store.js';

/** Test fake of the IdentityStore port. Holds only fake data. */
export class InMemoryIdentityStore implements IdentityStore {
  private readonly accounts = new Map<string, PersonAccount>();
  private readonly services = new Map<string, ServiceAccount>();
  private readonly revokedSessions = new Set<string>();
  private readonly revokedBefore = new Map<string, Date>();

  addPerson(ref: IdentityRef, account: PersonAccount): this {
    this.accounts.set(key(ref.issuer, ref.subject), account);
    return this;
  }

  addService(ref: ServiceRef, account: ServiceAccount): this {
    this.services.set(key(ref.issuer, ref.clientId), account);
    return this;
  }

  revokeSession(issuer: string, sessionId: string): this {
    this.revokedSessions.add(key(issuer, sessionId));
    return this;
  }

  /** Revokes every token of the account issued before `before`. */
  revokeTokensIssuedBefore(ref: IdentityRef, before: Date): this {
    this.revokedBefore.set(key(ref.issuer, ref.subject), before);
    return this;
  }

  findPersonAccount(ref: IdentityRef): Promise<PersonAccount | undefined> {
    return Promise.resolve(this.accounts.get(key(ref.issuer, ref.subject)));
  }

  isSessionRevoked(ref: SessionRef): Promise<boolean> {
    const cutOff = this.revokedBefore.get(key(ref.issuer, ref.subject));
    return Promise.resolve(
      this.revokedSessions.has(key(ref.issuer, ref.sessionId)) ||
        // Like core.is_session_revoked_at(): the last sign-in counts (review B1).
        (cutOff !== undefined &&
          (ref.authenticatedAt ?? ref.issuedAt).getTime() < cutOff.getTime()),
    );
  }

  isSessionDenylisted(ref: {
    readonly issuer: string;
    readonly sessionId: string;
  }): Promise<boolean> {
    return Promise.resolve(
      ref.sessionId === '' || this.revokedSessions.has(key(ref.issuer, ref.sessionId)),
    );
  }

  findServicePrincipal(ref: ServiceRef): Promise<ServiceAccount | undefined> {
    return Promise.resolve(this.services.get(key(ref.issuer, ref.clientId)));
  }
}

function key(...parts: string[]): string {
  return JSON.stringify(parts);
}
