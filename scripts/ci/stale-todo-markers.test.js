// Tests for stale-todo-markers.js. Run with: node --test scripts/ci/
// Milestone 2 task 1: a backend follow-up marker must not name a merged
// Milestone 1 task; migrations and the snapshot are mapped in the decision
// log instead, and web markers are only listed.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyMarkers, mergedTasks } from './stale-todo-markers.js';

describe('stale TODO markers (Milestone 2 task 1)', () => {
  it('reads the task id at the end of squash-merge subjects only', () => {
    const merged = mergedTasks([
      'feat(identity): add staff administration (M1-3) (#29)',
      'fix(finance): refund follow-ups (M1-28b)',
      'docs(repo): mention (M1-7) in the middle of a subject',
      'chore(repo): no task',
    ]);
    assert.deepEqual([...merged].sort(), ['M1-28b', 'M1-3']);
  });

  it('reports backend markers of merged tasks and ignores open ones', () => {
    const merged = new Set(['M1-7']);
    const found = classifyMarkers(
      [
        'apps/api/src/a.ts:3:// TODO(M1-7): send the email',
        'apps/api/src/b.ts:9:// TODO(M1-12): edge rules (open task)',
        'packages/contracts/src/c.ts:1: * FIXME(M1-7): later',
      ],
      merged,
      {},
    );
    assert.deepEqual(found.backend, [
      'apps/api/src/a.ts:3 M1-7',
      'packages/contracts/src/c.ts:1 M1-7',
    ]);
  });

  it('leaves migrations, the snapshot and docs out, and lists web markers apart', () => {
    const merged = new Set(['M1-28']);
    const found = classifyMarkers(
      [
        'apps/api/db/migrations/sis/x.pre.sql:4:-- TODO(M1-28): later',
        'apps/api/db/schema.snapshot.sql:9:-- TODO(M1-28): later',
        'docs/00-decision-log.md:1:| TODO(M1-28) |',
        'apps/web/src/lib/api.ts:7:// TODO(M1-28): use the route',
      ],
      merged,
      {},
    );
    assert.deepEqual(found.backend, []);
    assert.deepEqual(found.web, ['apps/web/src/lib/api.ts:7 M1-28']);
  });

  it('keeps a marker only where a decision keeps it', () => {
    const merged = new Set(['M1-29']);
    const kept = { 'apps/api/src/r.ts:M1-29': 'decision' };
    const found = classifyMarkers(
      ['apps/api/src/r.ts:5:// TODO(M1-29): day', 'apps/api/src/s.ts:5:// TODO(M1-29): day'],
      merged,
      kept,
    );
    assert.deepEqual(found.kept, ['apps/api/src/r.ts:5 M1-29']);
    assert.deepEqual(found.backend, ['apps/api/src/s.ts:5 M1-29']);
  });
});
