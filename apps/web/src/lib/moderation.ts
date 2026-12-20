import type { Criterion } from '@/mocks/fixtures';

/** Totals are computed in code, never by the model (SRS AI-ASSESS-05: deterministic totals, marks within bounds). */
export const totalOf = (criteria: Criterion[], scores: Record<string, number>) =>
  criteria.reduce((sum, c) => sum + (scores[c.id] ?? c.aiScore), 0);

/** The highest total the rubric allows. */
export const maxOf = (criteria: Criterion[]) => criteria.reduce((sum, c) => sum + c.max, 0);

/** What a moderator can do with an AI mark. */
export type DecisionKind = 'confirm' | 'adjust' | 'hold';

/** The moderator's form values. */
export interface DecisionInput {
  kind: DecisionKind | '';
  reason: string;
  criteria: Criterion[];
  scores: Record<string, number>;
}
/** What is still missing from the form. */
export type DecisionErrors = { kind?: string; reason?: string; scores?: string };

/** Says what to do next, never blames (README voice). */
export function validateDecision({
  kind,
  reason,
  criteria,
  scores,
}: DecisionInput): DecisionErrors {
  const e: DecisionErrors = {};
  if (!kind) e.kind = 'Choose what you want to do with these marks.';
  const out = criteria.find((c) => {
    const s = scores[c.id] ?? c.aiScore;
    return !Number.isFinite(s) || s < 0 || s > c.max;
  });
  if (out) e.scores = `${out.name}: enter a mark from 0 to ${out.max}.`;
  const changed = criteria.some((c) => (scores[c.id] ?? c.aiScore) !== c.aiScore);
  if (kind === 'confirm' && changed)
    e.kind = 'You changed a mark. Choose "Change the marks" so your reason is recorded.';
  if (kind === 'adjust' && !changed)
    e.kind = 'You have not changed any mark. Change a mark, or choose "Confirm the AI marks".';
  if ((kind === 'adjust' || kind === 'hold') && reason.trim().length < 10)
    e.reason = 'Write a short reason (at least 10 characters). It is saved with the decision.';
  return e;
}
