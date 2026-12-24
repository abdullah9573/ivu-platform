import { canonicalJson } from './refdata-files.js';
import type { RefdataChange, RefdataPlan } from './refdata-sync.js';

// The text form of a reference-data plan (Milestone 1 task 1): the CI dry
// run's diff and the CLI's output.

function show(value: unknown): string {
  return value !== null && typeof value === 'object' ? canonicalJson(value) : String(value);
}

/** The plan as text: one line per change and a summary (the CI dry-run diff). */
export function formatRefdataPlan(plan: RefdataPlan): string {
  const lines = [`reference data checksum ${plan.checksum}`];
  for (const change of plan.changes) {
    if (change.kind === 'insert') lines.push(`+ ${change.table} ${change.key}`);
    else if (change.kind === 'delete') lines.push(`- ${change.table} ${change.key}`);
    else {
      const detail = (change.columns ?? [])
        .map(({ column, from, to }) => `${column} ${show(from)} -> ${show(to)}`)
        .join('; ');
      lines.push(`~ ${change.table} ${change.key}: ${detail}`);
    }
  }
  for (const refusal of plan.refusals) {
    lines.push(`! ${refusal.table} ${refusal.key}: ${refusal.reason}`);
  }
  const count = (kind: RefdataChange['kind']) =>
    plan.changes.filter((change) => change.kind === kind).length;
  lines.push(
    `${count('insert')} insert(s), ${count('update')} update(s), ${count('delete')} delete(s), ${plan.refusals.length} refusal(s)`,
  );
  return lines.join('\n');
}
