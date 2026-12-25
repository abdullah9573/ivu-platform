import type { ScopeReplayGuard } from '../auth/scope-replay-guard.js';
import type { ValkeyConnection } from './valkey-connection.js';

/** The prefix of claimed scope token ids; the ACL allows only `ivu:aigw:*`. */
export const SCOPE_TOKEN_KEY_PREFIX = 'ivu:aigw:jti:';

/** Scope token ids claimed with SET NX PX on the gateway's Valkey connection. */
export class ValkeyScopeReplayGuard implements ScopeReplayGuard {
  constructor(private readonly connection: ValkeyConnection) {}

  async claimOnce(tokenId: string, ttlMs: number): Promise<boolean> {
    const client = await this.connection.ready();
    const set = await client.set(
      SCOPE_TOKEN_KEY_PREFIX + tokenId,
      '1',
      'PX',
      Math.max(1, Math.trunc(ttlMs)),
      'NX',
    );
    return set === 'OK';
  }
}
