import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { PermissionRuleMetadata } from '../../../../platform/authz/guard/permission-rules.js';
import { OnboardingController } from './onboarding.controller.js';

// Who works on teach-out funding (owner decision 2026-12-23 "A"; HEF-12,
// Decisions 37): franchise directors submit the evidence under
// `franchise.lifecycle.activate`; only HQ finance (`franchise.funding.check`,
// hq_finance_approver, pinned in role-catalog-policy.spec.ts) checks it and
// reads the funding review. The database refuses a decision without the
// code too (franchise-onboarding.int.spec.ts); the funding-review read has
// no second wall, so its code is pinned here (security review).

const reflector = new Reflector();

function permissionOf(method: keyof OnboardingController): string | undefined {
  const handler = OnboardingController.prototype[method] as (...args: never[]) => unknown;
  const rule = reflector.get(PermissionRuleMetadata, handler);
  return rule?.kind === 'permission' ? rule.permission : undefined;
}

describe('teach-out funding route permissions (owner decision 2026-12-23)', () => {
  it('lets only HQ finance check funding evidence and read the funding review', () => {
    for (const method of ['decideFunding', 'readForFundingReview'] as const) {
      expect([method, permissionOf(method)]).toEqual([method, 'franchise.funding.check']);
    }
  });

  it('keeps submitting funding and the onboarding read with the franchise director', () => {
    for (const method of ['submitFunding', 'read'] as const) {
      expect([method, permissionOf(method)]).toEqual([method, 'franchise.lifecycle.activate']);
    }
  });
});
