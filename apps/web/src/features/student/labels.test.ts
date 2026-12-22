import { blockedBy } from './labels';

describe('what a hold stops (03 section 2.7 hold_types; owner decision 2026-12-21)', () => {
  it('names every block a hold may have, in a fixed order', () => {
    expect(
      blockedBy({ registration: true, examEntry: true, award: true, officialTranscript: true }),
    ).toEqual([
      'Choosing new courses',
      'Entering exams',
      'Receiving your award',
      'Getting an official transcript',
    ]);
  });

  it('gives an empty list for a hold that stops nothing, so the page shows no list', () => {
    expect(
      blockedBy({ registration: false, examEntry: false, award: false, officialTranscript: false }),
    ).toEqual([]);
  });
});
