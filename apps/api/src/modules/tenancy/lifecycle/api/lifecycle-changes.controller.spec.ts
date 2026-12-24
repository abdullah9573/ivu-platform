import { PendingLifecycleChangeQuerySchema } from '@ivu/contracts';
import { Reflector } from '@nestjs/core';
import { HQ_TENANT_OBJECT } from '../../../../platform/index.js';
import { PermissionRuleMetadata } from '../../../../platform/authz/guard/permission-rules.js';
import { LifecycleChangesController } from './lifecycle-changes.controller.js';

// The pending lifecycle change list (Milestone 1 task 15b): HQ only, on the
// fixed HQ object (never an id from the request), and only the documented
// query. The per-change permission filter is tested against the database in
// tenant-lifecycle.int.spec.ts.

describe('pending lifecycle change route (task 15b)', () => {
  it('checks core.tenant.read on the fixed HQ object', () => {
    const rule = new Reflector().get(
      PermissionRuleMetadata,
      LifecycleChangesController.prototype.list,
    );
    expect(rule).toEqual({
      kind: 'permission',
      permission: 'core.tenant.read',
      object: HQ_TENANT_OBJECT,
    });
  });

  it('accepts only status=pending and a limit from 1 to 100', () => {
    expect(PendingLifecycleChangeQuerySchema.parse({ status: 'pending' })).toEqual({
      status: 'pending',
      limit: 50,
    });
    for (const bad of [
      {},
      { status: 'applied' },
      { status: 'pending', limit: '0' },
      { status: 'pending', limit: '101' },
      { status: 'pending', tenantId: '019b2a00-0000-7000-8000-000000000001' },
    ]) {
      expect(PendingLifecycleChangeQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});
