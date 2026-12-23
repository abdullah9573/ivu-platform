import { Reflector } from '@nestjs/core';
import { StepUpMetadata } from '../../../../platform/auth/auth.decorators.js';
import { HqEligibilityController } from './eligibility.controller.js';

// The HQ officer's high-stakes steps need a fresh step-up (Milestone 1 task
// 26, security review; threat model IDN-10): deciding an exception,
// confirming an identity and downloading an identity document.

const reflector = new Reflector();
const stepUp = (method: keyof HqEligibilityController) =>
  reflector.get(StepUpMetadata, HqEligibilityController.prototype[method]);

describe('HQ eligibility routes need step-up (task 26)', () => {
  it('marks the exception decision, the identity confirmation and the identity download', () => {
    expect(stepUp('decide')).toBe(true);
    expect(stepUp('confirmIdentity')).toBe(true);
    expect(stepUp('downloadIdentity')).toBe(true);
  });

  it('keeps reads and the evidence download without it', () => {
    expect(stepUp('read')).toBeUndefined();
    expect(stepUp('download')).toBeUndefined();
  });
});
