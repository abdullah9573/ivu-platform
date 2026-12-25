import { AI_SCHEMA_ONLY_WRITERS } from './manifest-checks.js';
import { FUNCTION_GRANTS, RLS_MANIFEST } from './rls-manifest.js';

const WRITES = new Set<string>(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']);

/** Every table a role may write, from table and column grants of the manifest. */
function tablesWrittenBy(role: string): string[] {
  return RLS_MANIFEST.filter((entry) => {
    const whole = (entry.grants[role] ?? []).some((privilege) => WRITES.has(privilege));
    const byColumn = Object.values(entry.columnGrants?.[role] ?? {}).some((privileges) =>
      privileges.some((privilege) => WRITES.has(privilege)),
    );
    return whole || byColumn;
  }).map((entry) => entry.table);
}

describe('RLS manifest rules (D3)', () => {
  it('declares a tenant-key exception only for the outbox relay index (R2-N1)', () => {
    const exceptions = RLS_MANIFEST.filter((entry) => (entry.tenantKeyExceptions ?? []).length > 0);

    expect(
      exceptions.map((entry) => [entry.table, entry.kind, entry.tenantKeyExceptions, entry.grants]),
    ).toEqual([
      [
        'core.outbox',
        'T',
        [{ index: 'outbox_relay_idx', columns: ['writer_xid', 'id'] }],
        { app_outbox_relay: ['SELECT'] },
      ],
    ]);
  });

  // "AI proposes, services decide" (SRS §2, §18; Milestone 2 task 17).
  it.each(AI_SCHEMA_ONLY_WRITERS)('lets %s write only ai tables', (role) => {
    expect(tablesWrittenBy(role).filter((table) => !table.startsWith('ai.'))).toEqual([]);
  });

  it('lets the gateway only insert agent runs', () => {
    expect(tablesWrittenBy('app_ai_gateway')).toEqual(['ai.agent_runs']);
    const entry = RLS_MANIFEST.find((candidate) => candidate.table === 'ai.agent_runs');
    const privileges = new Set(Object.values(entry?.columnGrants?.app_ai_gateway ?? {}).flat());
    expect([...privileges]).toEqual(['INSERT']);
  });

  it('lets AI service roles execute only context functions outside the ai schema', () => {
    for (const role of AI_SCHEMA_ONLY_WRITERS) {
      const functions = Object.entries(FUNCTION_GRANTS)
        .filter(([, roles]) => roles.includes(role))
        .map(([name]) => name)
        .filter((name) => !name.startsWith('app.') && !name.startsWith('ai.'));
      expect({ role, functions }).toEqual({ role, functions: [] });
    }
  });
});
