import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { PermissionRuleMetadata } from '../../../../platform/authz/guard/permission-rules.js';
import type { ObjectStorage } from '../../../files/index.js';
import type { ESignatureProvider } from '../../agreements/domain/e-signature.js';
import { FranchiseModule } from '../../franchise.module.js';
import {
  CaseEvidenceController,
  FRANCHISE_REVIEWER_DOWNLOADS,
} from './case-evidence.controller.js';

// Who downloads a case's evidence (Milestone 1 task 6b, Decisions 53): the
// people whose decide route checks the same code (tasks 19 to 21; HQ
// finance for funding, owner decision 2026-12-23). The files module checks
// the purpose's reviewing code again, and the case rules decide the rest
// (franchise-evidence-reads.int.spec.ts).

const reflector = new Reflector();

function permissionOf(method: keyof CaseEvidenceController): string | undefined {
  const handler = CaseEvidenceController.prototype[method] as (...args: never[]) => unknown;
  const rule = reflector.get(PermissionRuleMetadata, handler);
  return rule?.kind === 'permission' ? rule.permission : undefined;
}

describe('case evidence route permissions (M1-6b)', () => {
  it('checks the code of the people who decide each case', () => {
    expect(
      (['application', 'agreement', 'teachOutPlan', 'funding', 'onboarding'] as const).map(
        (method) => [method, permissionOf(method)],
      ),
    ).toEqual([
      ['application', 'franchise.application.decide'],
      ['agreement', 'franchise.agreement.approve'],
      ['teachOutPlan', 'franchise.lifecycle.activate'],
      ['funding', 'franchise.funding.check'],
      ['onboarding', 'franchise.lifecycle.activate'],
    ]);
  });
});

describe('reviewer downloads switch (M1-6b, TODO(M1-12))', () => {
  function switchOf(reviewerDownloads?: boolean): unknown {
    const module = FranchiseModule.forRoot({
      keyStore: {} as never,
      applicantClientIds: [],
      eSignature: {} as ESignatureProvider,
      fileStorage: {} as ObjectStorage,
      ...(reviewerDownloads === undefined ? {} : { reviewerDownloads }),
    });
    const provider = (module.providers ?? []).find(
      (item) =>
        typeof item === 'object' &&
        'provide' in item &&
        item.provide === FRANCHISE_REVIEWER_DOWNLOADS,
    ) as { useValue: unknown } | undefined;
    return provider?.useValue;
  }

  it('is off unless the app turns it on (fail closed until the nosniff policy)', () => {
    expect(switchOf()).toBe(false);
    expect(switchOf(false)).toBe(false);
    expect(switchOf(true)).toBe(true);
  });
});
