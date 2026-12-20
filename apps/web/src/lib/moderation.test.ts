import { modItems } from '@/mocks/fixtures';
import { maxOf, totalOf, validateDecision } from './moderation';

const first = modItems[0];
if (!first) throw new Error('The test fixtures need at least one moderation item.');
const item = first;

describe('moderation rules', () => {
  it('AI-ASSESS-05: adds criterion marks in code', () => {
    expect(totalOf(item.criteria, {})).toBe(14);
    expect(totalOf(item.criteria, { c2: 5 })).toBe(17);
    expect(maxOf(item.criteria)).toBe(20);
  });
  it('AI-ASSESS-07: needs a reason to change marks', () => {
    const e = validateDecision({
      kind: 'adjust',
      reason: '',
      criteria: item.criteria,
      scores: { c2: 5 },
    });
    expect(e.reason).toMatch(/reason/);
  });
  it('AI-ASSESS-05: does not accept marks above the maximum', () => {
    const e = validateDecision({
      kind: 'adjust',
      reason: 'The answer covers worst-case cost.',
      criteria: item.criteria,
      scores: { c2: 9 },
    });
    expect(e.scores).toMatch(/0 to 6/);
  });
  it('AI-ASSESS-07: rejects "confirm" when a mark was changed', () => {
    const e = validateDecision({
      kind: 'confirm',
      reason: '',
      criteria: item.criteria,
      scores: { c1: 3 },
    });
    expect(e.kind).toMatch(/Change the marks/);
  });
  it('AI-ASSESS-07: accepts a plain confirmation', () => {
    expect(
      validateDecision({ kind: 'confirm', reason: '', criteria: item.criteria, scores: {} }),
    ).toEqual({});
  });
});
