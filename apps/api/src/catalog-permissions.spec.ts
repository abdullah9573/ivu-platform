import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { PermissionRuleMetadata } from './platform/authz/guard/permission-rules.js';
import { CatalogEntriesController } from './modules/admissions/index.js';

// Who may do what with catalog entries (Milestone 1 task 22; owner decision
// on PR #76): counsellors draft under admissions.lead.manage (OPS-02); only
// the franchise admin's admissions.catalog_entry.publish publishes,
// withdraws and reviews what the public sees (OPS-10).

const reflector = new Reflector();

function permissionOf(method: keyof CatalogEntriesController): string | undefined {
  const handler = CatalogEntriesController.prototype[method] as (...args: never[]) => unknown;
  const rule = reflector.get(PermissionRuleMetadata, handler);
  return rule?.kind === 'permission' ? rule.permission : undefined;
}

describe('catalog entry route permissions (task 22, OPS-10)', () => {
  it('needs the publish permission to publish, withdraw and review', () => {
    for (const method of ['publish', 'withdraw', 'review'] as const) {
      expect([method, permissionOf(method)]).toEqual([method, 'admissions.catalog_entry.publish']);
    }
  });

  it('keeps drafting and reading drafts with the recruitment permission', () => {
    for (const method of ['create', 'list', 'read', 'listIntakes'] as const) {
      expect([method, permissionOf(method)]).toEqual([method, 'admissions.lead.manage']);
    }
  });
});
