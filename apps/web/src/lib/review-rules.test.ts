import { afterEach, describe, expect, it } from 'vitest';
import { permissionsFor } from '@/features/auth/permissions';
import { modItems } from '@/mocks/fixtures';
import { mockApi, resetMockStore } from '@/mocks/server';
import type { DecisionBody, Viewer } from './api';

const viewer = (personId: string, permissions: string[] = permissionsFor('staff')): Viewer => ({
  personId,
  displayName: 'Example Person',
  permissions,
});
const refund = async (who: Viewer, id: string) =>
  (await mockApi.rows('finance/refunds', who)).find((r) => r.id === id);

afterEach(resetMockStore);

describe('server rules', () => {
  it('LMS-EXAM-06: lets a second marker decide a held item, but not the person who held it', async () => {
    const item = modItems.find((m) => !m.decision)!;
    const body: DecisionBody = { kind: 'hold', reason: 'Please mark this again.', scores: {} };
    await mockApi.decide(item.id, body, viewer('p-one'), 'key-1');
    await expect(mockApi.decide(item.id, body, viewer('p-one'), 'key-2')).rejects.toMatchObject({
      status: 409,
    });
    const decided = await mockApi.decide(
      item.id,
      { ...body, kind: 'confirm' },
      viewer('p-two'),
      'key-3',
    );
    expect(decided.status).toBe('ready');
    expect(decided.decision?.totalX100).toBeGreaterThan(0);
  });

  it('FINF-04: offers approval only to another person who holds the permission', async () => {
    expect((await refund(viewer('p-other'), 'rf2'))?.allowedActions).toEqual([
      'approve',
      'decline',
    ]);
    expect((await refund(viewer('p-staff'), 'rf2'))?.allowedActions).toEqual([]);
    const reader = viewer('p-other', ['finance.refund.request']);
    expect((await refund(reader, 'rf2'))?.allowedActions).toEqual([]);
    await expect(
      mockApi.runAction('finance/refunds', 'rf2', 'approve', {}, viewer('p-staff'), 'k'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('FINF-04: refuses a command from the wrong status', async () => {
    await expect(
      mockApi.runAction('finance/refunds', 'rf3', 'approve', {}, viewer('p-other'), 'k'),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('OPS-06: only the receiving centre is offered the transfer', async () => {
    const who = { ...viewer('p-other', permissionsFor('franchise')), tenantId: 't-franchise' };
    const list = await mockApi.rows('franchise/transfers', who);
    expect(list.find((r) => r.id === 'tr1')?.allowedActions).toEqual(['accept']);
    expect(list.find((r) => r.id === 'tr3')?.allowedActions).toEqual([]);
    await expect(
      mockApi.runAction('franchise/transfers', 'tr3', 'accept', {}, who, 'k'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('CMS-ADM-05: sets the status of a new record itself and repeats nothing on retry', async () => {
    const who = viewer('p-student', permissionsFor('student'));
    const first = await mockApi.create('me/appeals', { subject: 'Mark' }, who, 'same');
    const again = await mockApi.create('me/appeals', { subject: 'Mark' }, who, 'same');
    expect(first).toMatchObject({ status: 'New', requestedById: 'p-student' });
    expect(again.id).toBe(first.id);
  });
});
