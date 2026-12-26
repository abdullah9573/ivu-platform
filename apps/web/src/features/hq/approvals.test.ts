import { configureApiAuth, liveApi } from '@/lib/api';
import { cleanName, mayDecide, memberLabel, personLabel } from './approvals';

const approver = { personId: 'p-approver', permissions: ['core.role_grant.manage'] };

describe('mayDecide: the two-person rule on screen (SEC-02, TEN-05, tasks 3 and 4)', () => {
  const request = { requestedBy: 'p-requester', aboutPersonId: 'p-target', pending: true };

  it('offers the decision to another person who holds the permission', () => {
    expect(mayDecide(request, approver, 'core.role_grant.manage')).toBe(true);
  });

  it('never offers a requester the approval of their own request', () => {
    const requester = { ...approver, personId: 'p-requester' };
    expect(mayDecide(request, requester, 'core.role_grant.manage')).toBe(false);
  });

  it('never offers the person the request is about the decision', () => {
    const target = { ...approver, personId: 'p-target' };
    expect(mayDecide(request, target, 'core.role_grant.manage')).toBe(false);
  });

  it('denies while the person the request is about is not known (fail closed)', () => {
    expect(
      mayDecide({ ...request, aboutPersonId: undefined }, approver, 'core.role_grant.manage'),
    ).toBe(false);
    expect(mayDecide({ ...request, aboutPersonId: null }, approver, 'core.role_grant.manage')).toBe(
      true,
    );
  });

  it('never offers either matched person a duplicate decision', () => {
    const both = { ...request, aboutPersonId: ['p-a', 'p-b'] };
    expect(mayDecide(both, { ...approver, personId: 'p-b' }, 'core.role_grant.manage')).toBe(false);
  });

  it('never offers the first approver the second approval (data model 2.19.8)', () => {
    const once = { ...request, approvedBy: ['p-approver'] };
    expect(mayDecide(once, approver, 'core.role_grant.manage')).toBe(false);
    expect(mayDecide(once, { ...approver, personId: 'p-second' }, 'core.role_grant.manage')).toBe(
      true,
    );
  });

  it('refuses a record ID that could change the route', () => {
    expect(() => liveApi.approveRoleGrant(viewer, '..', 'k')).toThrow();
  });

  it('denies without the permission, on a closed request and without a signed-in person', () => {
    expect(mayDecide(request, { ...approver, permissions: [] }, 'core.role_grant.manage')).toBe(
      false,
    );
    expect(mayDecide({ ...request, pending: false }, approver, 'core.role_grant.manage')).toBe(
      false,
    );
    expect(mayDecide(request, { ...approver, personId: '' }, 'core.role_grant.manage')).toBe(false);
  });
});

describe('personLabel (Decisions 14: staff answers carry IDs, not names)', () => {
  it('names the viewer "you" and anyone else by a short reference', () => {
    expect(personLabel('p-1', 'p-1')).toBe('you');
    expect(personLabel('00000000-0000-4000-8000-000000009004', 'p-1')).toBe(
      'staff member 00009004',
    );
    expect(personLabel('00000000-0000-4000-8000-000000005101', 'p-1', 'person')).toBe(
      'person 00005101',
    );
  });
});

describe('approvals ask for step-up (RFC 9470, task 37 helper)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const challenge = () =>
    new Response('{}', {
      status: 401,
      headers: {
        'WWW-Authenticate':
          'Bearer error="insufficient_user_authentication", acr_values="mfa", max_age=300',
      },
    });

  it.each([
    [
      'an identity check',
      () =>
        liveApi.confirmIdentity(
          viewer,
          '00000000-0000-4000-8000-000000000a61',
          { method: 'video_call', result: 'confirmed', reasonCode: null, documentId: null },
          'k0',
        ),
      /\/v1\/applications\/00000000-0000-4000-8000-000000000a61\/identity-confirmations$/,
    ],
    [
      'a role grant',
      () => liveApi.approveRoleGrant(viewer, '00000000-0000-4000-8000-000000000201', 'k1'),
      /\/v1\/tenants\/t-hq\/role-grants\/00000000-0000-4000-8000-000000000201\/approve$/,
    ],
    [
      'a privileged removal',
      () =>
        liveApi.decidePrivilegedRemoval(
          viewer,
          '00000000-0000-4000-8000-000000000301',
          'approve',
          'k2',
        ),
      /\/v1\/privileged-removals\/00000000-0000-4000-8000-000000000301\/approve$/,
    ],
    [
      'a fee version',
      // A franchise's local fees are decided under the franchise's own tenant (data model 4.3).
      () =>
        liveApi.decideFeeScheduleVersion(
          viewer,
          { id: 'f1', tenantId: 't-franchise' },
          'approve',
          'k3',
        ),
      /\/v1\/tenants\/t-franchise\/fee-schedule-versions\/f1\/approve$/,
    ],
  ])('turns the challenge on %s into a step-up sign-in', async (_name, call, path) => {
    const fetchMock = vi.fn(async () => challenge());
    vi.stubGlobal('fetch', fetchMock);
    const onStepUp = vi.fn();
    const onSignedOut = vi.fn();
    configureApiAuth({ accessToken: async () => 'FAKE-ACCESS', onStepUp, onSignedOut });
    await expect(call()).rejects.toMatchObject({ status: 401 });
    expect(onStepUp).toHaveBeenCalledWith({ acrValues: 'mfa', maxAge: 300 });
    expect(onSignedOut).not.toHaveBeenCalled();
    const [url, init] = (fetchMock.mock.calls[0] ?? []) as unknown as [string, RequestInit];
    expect(url).toMatch(path);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Idempotency-Key')).toMatch(/^k\d$/);
  });
});

const viewer = {
  personId: 'p-approver',
  displayName: 'Example Person',
  permissions: [],
  tenantId: 't-hq',
};

describe('memberLabel (staff lists show the display name the API returns, M2-4)', () => {
  const member = {
    personId: '00000000-0000-4000-8000-0000000000aa',
    displayName: 'Example Person',
  };

  it('names the viewer "you" and another member by name with the unique reference', () => {
    expect(memberLabel(member, member.personId)).toBe('you');
    expect(memberLabel(member, 'p-viewer')).toBe('Example Person (staff member 000000AA)');
  });

  it('keeps two people with the same name apart', () => {
    const twin = {
      personId: '00000000-0000-4000-8000-0000000000bb',
      displayName: 'Example Person',
    };
    expect(memberLabel(twin, 'p-viewer')).not.toBe(memberLabel(member, 'p-viewer'));
  });

  it('falls back to the short reference when the API gives no name', () => {
    expect(memberLabel({ ...member, displayName: null }, 'p-viewer')).toBe('staff member 000000AA');
    expect(memberLabel({ ...member, displayName: '  ' }, 'p-viewer')).toBe('staff member 000000AA');
  });

  it('strips control and bidirectional characters from names', () => {
    expect(cleanName('Example\u202E nosreP\u202C')).toBe('Example nosreP');
    expect(cleanName('Ex\u0000am\u200Fple\tPerson\n')).toBe('Example Person');
    expect(cleanName('Exa\u200Bmple\uFEFF Per\u2060son')).toBe('Example Person');
    expect(memberLabel({ ...member, displayName: '\u2066\u2069' }, 'p-viewer')).toBe(
      'staff member 000000AA',
    );
  });
});
