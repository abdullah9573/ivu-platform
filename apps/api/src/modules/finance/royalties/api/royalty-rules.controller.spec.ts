import { Reflector } from '@nestjs/core';
import { StepUpMetadata } from '../../../../platform/auth/auth.decorators.js';
import { RoyaltyRulesController } from './royalty-rules.controller.js';

// A royalty rule decision needs a fresh step-up, as every approval of money
// terms (Milestone 2 task 20; D16, as the refund rule decision of task 54);
// proposals and reads do not.

const reflector = new Reflector();
const stepUp = (method: keyof RoyaltyRulesController) =>
  reflector.get(StepUpMetadata, RoyaltyRulesController.prototype[method]);

describe('royalty rule routes need step-up for the decision (M2-20)', () => {
  it('marks the decision', () => {
    expect(stepUp('decide')).toBe(true);
  });

  it('keeps the proposal and the reads without it', () => {
    expect(stepUp('propose')).toBeUndefined();
    expect(stepUp('list')).toBeUndefined();
    expect(stepUp('read')).toBeUndefined();
  });
});
