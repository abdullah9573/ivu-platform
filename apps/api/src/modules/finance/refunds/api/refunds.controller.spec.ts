import { Reflector } from '@nestjs/core';
import { StepUpMetadata } from '../../../../platform/auth/auth.decorators.js';
import { RefundRulesController } from './refund-rules.controller.js';
import { RefundsController } from './refunds.controller.js';

// A refund approval, sending an approved refund and a refund-rule decision
// need a fresh step-up (Milestone 1 task 54 "Done when": an approval
// without fresh step-up is refused; CMS-FIN-03, Decisions 45); requests,
// proposals and reads do not.

const reflector = new Reflector();
const refundStepUp = (method: keyof RefundsController) =>
  reflector.get(StepUpMetadata, RefundsController.prototype[method]);
const ruleStepUp = (method: keyof RefundRulesController) =>
  reflector.get(StepUpMetadata, RefundRulesController.prototype[method]);

describe('refund routes need step-up where money moves (M1-54)', () => {
  it('marks the refund decision, the send and the rule decision', () => {
    expect(refundStepUp('decide')).toBe(true);
    expect(refundStepUp('send')).toBe(true);
    expect(ruleStepUp('decide')).toBe(true);
  });

  it('keeps requests, proposals and reads without it', () => {
    expect(refundStepUp('request')).toBeUndefined();
    expect(refundStepUp('list')).toBeUndefined();
    expect(refundStepUp('read')).toBeUndefined();
    expect(ruleStepUp('propose')).toBeUndefined();
    expect(ruleStepUp('list')).toBeUndefined();
    expect(ruleStepUp('read')).toBeUndefined();
  });
});
