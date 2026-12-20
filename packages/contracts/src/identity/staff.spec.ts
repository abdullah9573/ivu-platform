import {
  CreateInvitationRequestSchema,
  CreateStaffRequestSchema,
  CreatedInvitationSchema,
  EndMembershipRequestSchema,
  ListRoleGrantsQuerySchema,
  MembershipSchema,
  RequestRoleGrantRequestSchema,
} from '../index.js';

// The staff administration contracts (Milestone 1 task 3; threat model
// API-1, API-4, AUD-5, TOP-8): strict bodies, codes instead of free text
// where the audit trail keeps them, and no personal data in responses.

const ID = '019b2a00-0000-7000-8000-000000000001';

describe('staff administration contracts (Milestone 1 task 3)', () => {
  it('refuses a body that tries to set a person, a status or a scope (API-1)', () => {
    const invite = { kind: 'staff', email: 'new.staff@example.com' };
    const staff = {
      kind: 'staff',
      givenName: 'Example',
      familyName: 'Staff',
      email: 'new.staff@example.com',
    };
    const grant = { membershipId: ID, roleCode: 'counsellor' };

    expect(CreateInvitationRequestSchema.safeParse(invite).success).toBe(true);
    expect(CreateStaffRequestSchema.safeParse(staff).success).toBe(true);
    expect(RequestRoleGrantRequestSchema.safeParse(grant).success).toBe(true);
    for (const extra of [{ personId: ID }, { tenantId: ID }, { status: 'active' }]) {
      expect(CreateInvitationRequestSchema.safeParse({ ...invite, ...extra }).success).toBe(false);
      expect(CreateStaffRequestSchema.safeParse({ ...staff, ...extra }).success).toBe(false);
      expect(RequestRoleGrantRequestSchema.safeParse({ ...grant, ...extra }).success).toBe(false);
    }
    // A verified-email flag can never come from an administrator (IDN-3, S3).
    expect(CreateStaffRequestSchema.safeParse({ ...staff, emailVerified: true }).success).toBe(
      false,
    );
  });

  it('offers no object-scoped grants until their tuples exist (task 22 rule)', () => {
    expect(
      RequestRoleGrantRequestSchema.safeParse({
        membershipId: ID,
        roleCode: 'marker',
        scopeObject: { type: 'section', id: ID },
      }).success,
    ).toBe(false);
  });

  it('takes reason codes, never free text, where the audit trail keeps them (AUD-5)', () => {
    expect(EndMembershipRequestSchema.safeParse({ reasonCode: 'contract_ended' }).success).toBe(
      true,
    );
    expect(
      EndMembershipRequestSchema.safeParse({ reasonCode: 'Left after a dispute with Example' })
        .success,
    ).toBe(false);
  });

  it('refuses names with control or bidi override characters', () => {
    const base = { kind: 'staff', familyName: 'Staff', email: 'new.staff@example.com' };

    expect(
      CreateStaffRequestSchema.safeParse({ ...base, givenName: 'Exa\u202Emple' }).success,
    ).toBe(false);
    expect(CreateStaffRequestSchema.safeParse({ ...base, givenName: 'Exa\nmple' }).success).toBe(
      false,
    );
  });

  it("refuses the characters Keycloak's person-name rule refuses, and keeps real names (review N1)", () => {
    const base = { kind: 'staff', familyName: 'Staff', email: 'new.staff@example.com' };
    for (const name of ['Exa<mple', 'Exa/mple', 'Exa(mple)', 'Exa&mple', 'Exa;mple']) {
      expect(CreateStaffRequestSchema.safeParse({ ...base, givenName: name }).success).toBe(false);
    }
    for (const name of ["O'Example", 'Example-Staff', 'Ex\u00e1mple St\u00e4ff', 'Example Jr.']) {
      expect(CreateStaffRequestSchema.safeParse({ ...base, givenName: name }).success).toBe(true);
    }
  });

  it('keeps names and emails out of memberships, and the token only on creation', () => {
    expect(Object.keys(MembershipSchema.shape)).not.toEqual(
      expect.arrayContaining(['email', 'givenName', 'familyName']),
    );
    expect(Object.keys(CreatedInvitationSchema.shape)).toContain('token');
    expect(Object.keys(CreatedInvitationSchema.shape)).not.toContain('email');
  });

  it('caps the grant list page size (API-7)', () => {
    expect(ListRoleGrantsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(ListRoleGrantsQuerySchema.parse({}).limit).toBe(50);
  });
});
