import { Reflector } from '@nestjs/core';
import { StepUpMetadata } from '../../../../platform/auth/auth.decorators.js';
import { PermissionRuleMetadata } from '../../../../platform/authz/guard/permission-rules.js';
import { LeadDailyCapController } from './lead-daily-cap.controller.js';

// HQ's daily lead limit (Milestone 1 task 23b): only HQ's franchise
// permission reaches either route, checked on the path's tenant, and a
// change needs a fresh step-up (raising a limit widens what a franchise may
// do); reading it does not.

const reflector = new Reflector();
const route = (method: keyof LeadDailyCapController) =>
  LeadDailyCapController.prototype[method] as (...args: never[]) => unknown;

describe('HQ daily lead limit routes (task 23b)', () => {
  it("checks HQ's franchise permission on the path's tenant for both routes", () => {
    for (const method of ['read', 'set'] as const) {
      expect(reflector.get(PermissionRuleMetadata, route(method))).toEqual({
        kind: 'permission',
        permission: 'franchise.lifecycle.activate',
        object: { type: 'tenant', from: 'param', name: 'tenantId' },
      });
    }
  });

  it('marks the change with step-up and leaves the read without it', () => {
    expect(reflector.get(StepUpMetadata, route('set'))).toBe(true);
    expect(reflector.get(StepUpMetadata, route('read'))).toBeUndefined();
  });
});
