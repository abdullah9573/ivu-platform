import { noticeKey } from '../infrastructure/notice-planning.js';
import { personEmailStatus, selfScope } from './own-notices.js';

// What the person sees of their email, and the notice's exactly-once key
// (Milestone 1 task 59; CMS-AWARD-05).

describe('in-app notices (M1-59)', () => {
  it.each([
    [null, null],
    ['pending', 'pending'],
    ['sending', 'pending'],
    ['failed', 'pending'],
    ['sent', 'sent'],
    ['rejected', 'failed'],
    ['skipped', 'skipped'],
  ] as const)('shows the email status %s as %s', (stored, shown) => {
    expect(personEmailStatus(stored)).toBe(shown);
  });

  it('keys a notice by template, subject and person, apart from the email key', () => {
    expect(
      noticeKey({
        templateCode: 'identity.role_granted',
        subjectType: 'core.role_grant',
        subjectId: '019b2a00-0000-7000-8000-0000000000c1',
        personId: '019b2a00-0000-7000-8000-0000000000a1',
      }),
    ).toBe(
      'in_app:identity.role_granted:core.role_grant:019b2a00-0000-7000-8000-0000000000c1:019b2a00-0000-7000-8000-0000000000a1',
    );
  });

  it('reads in self scope only: no tenant, the caller as person', () => {
    expect(selfScope('019b2a00-0000-7000-8000-0000000000a1')).toEqual({
      tenantIds: [],
      personId: '019b2a00-0000-7000-8000-0000000000a1',
      scopeAll: false,
    });
  });
});
