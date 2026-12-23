import { Reflector } from '@nestjs/core';
import { StepUpMetadata } from '../../../../platform/auth/auth.decorators.js';
import { HqCreditTransfersController } from './equivalence.controller.js';

// The equivalence decision is a high-stakes academic step and needs a fresh
// step-up (Milestone 1 task 56; threat model IDN-10), as the HQ eligibility
// decisions of task 26 do; the reads and the evidence download do not.

const reflector = new Reflector();
const stepUp = (method: keyof HqCreditTransfersController) =>
  reflector.get(StepUpMetadata, HqCreditTransfersController.prototype[method]);

describe('HQ equivalence routes (task 56)', () => {
  it('marks the decision with step-up', () => {
    expect(stepUp('decide')).toBe(true);
  });

  it('keeps the queue, the case and the evidence download without it', () => {
    expect(stepUp('queue')).toBeUndefined();
    expect(stepUp('read')).toBeUndefined();
    expect(stepUp('download')).toBeUndefined();
  });
});
