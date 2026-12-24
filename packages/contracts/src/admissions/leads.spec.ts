import {
  CreateLeadRequestSchema,
  DecideLeadDisputeRequestSchema,
  LeadSchema,
  ListLeadsQuerySchema,
  RecordContactRequestSchema,
  SetLeadDailyCapRequestSchema,
} from '../index.js';

// The lead contracts (Milestone 1 task 23; OPS-02; threat model API-1,
// PG-12): the client names the person, the catalog entry, the campaign and
// the consent; never the tenant, the status, the counsellor, a time or who
// captured the consent. A lead answer carries no email and nothing about
// another franchise.

const ID = '019b2a00-0000-7000-8000-000000000001';
const valid = {
  givenName: 'Example',
  familyName: 'Lead',
  email: 'lead@example.test',
  catalogEntryId: ID,
  campaignSource: 'spring_fair_2027',
  consent: { noticeVersionId: ID, method: 'paper' },
};

describe('lead contracts (Milestone 1 task 23)', () => {
  it('accepts a new lead with its consent, with or without a phone number', () => {
    expect(CreateLeadRequestSchema.safeParse(valid).success).toBe(true);
    expect(CreateLeadRequestSchema.safeParse({ ...valid, phone: '+10000000000' }).success).toBe(
      true,
    );
  });

  it('refuses a lead without consent or with an unknown consent method', () => {
    expect(CreateLeadRequestSchema.safeParse({ ...valid, consent: undefined }).success).toBe(false);
    expect(
      CreateLeadRequestSchema.safeParse({ ...valid, consent: { ...valid.consent, method: 'sms' } })
        .success,
    ).toBe(false);
  });

  it('refuses fields the server sets (API-1)', () => {
    for (const extra of [
      { tenantId: ID },
      { status: 'qualified' },
      { assignedMembershipId: ID },
      { createdAt: '2026-12-22T00:00:00Z' },
      { programme: 'Free text programme' },
    ]) {
      expect(CreateLeadRequestSchema.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
    expect(
      CreateLeadRequestSchema.safeParse({
        ...valid,
        consent: { ...valid.consent, capturedBy: ID },
      }).success,
    ).toBe(false);
    // The purpose is the server's: a client cannot record consent under another one.
    expect(
      CreateLeadRequestSchema.safeParse({
        ...valid,
        consent: { ...valid.consent, purposeCode: 'marketing' },
      }).success,
    ).toBe(false);
  });

  it('keeps campaign sources to codes, so no personal data reaches them', () => {
    for (const campaignSource of ['Spring Fair', 'lead@example.test', '', 'a'.repeat(65)]) {
      expect(CreateLeadRequestSchema.safeParse({ ...valid, campaignSource }).success).toBe(false);
    }
  });

  it('refuses names with control characters or characters Keycloak refuses', () => {
    for (const givenName of ['Exa\u0000mple', 'Example<script>', '']) {
      expect(CreateLeadRequestSchema.safeParse({ ...valid, givenName }).success).toBe(false);
    }
  });

  it('has no field for an email or another tenant in a lead answer (OPS-02)', () => {
    const lead = {
      id: ID,
      displayName: 'Example Lead',
      catalogEntryId: ID,
      campaignSource: 'spring_fair_2027',
      assignedMembershipId: null,
      status: 'contacted',
      consent: 'given',
      duplicateCheck: 'duplicate',
      disputeId: ID,
      phoneMasked: null,
      firstContactAt: '2026-12-22T00:00:00.000Z',
      firstContactMethod: 'phone',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      allowedActions: [],
    };
    expect(LeadSchema.safeParse(lead).success).toBe(true);
    for (const extra of [
      { email: 'lead@example.test' },
      { otherTenantId: ID },
      { otherLeadId: ID },
    ]) {
      expect(LeadSchema.safeParse({ ...lead, ...extra }).success).toBe(false);
    }
  });

  it('keeps list queries strict and decisions to the two codes', () => {
    expect(ListLeadsQuerySchema.safeParse({ status: 'new' }).success).toBe(true);
    expect(ListLeadsQuerySchema.safeParse({ tenantId: ID }).success).toBe(false);
    expect(DecideLeadDisputeRequestSchema.safeParse({ decision: 'both_keep' }).success).toBe(true);
    expect(DecideLeadDisputeRequestSchema.safeParse({ decision: 'merge' }).success).toBe(false);
  });

  it('needs the method and time of a first contact, and nothing else', () => {
    const contact = { method: 'phone', contactedAt: '2026-12-22T09:00:00Z' };
    expect(RecordContactRequestSchema.safeParse(contact).success).toBe(true);
    expect(RecordContactRequestSchema.safeParse({ method: 'phone' }).success).toBe(false);
    expect(
      RecordContactRequestSchema.safeParse({ ...contact, method: 'carrier_pigeon' }).success,
    ).toBe(false);
    expect(RecordContactRequestSchema.safeParse({ ...contact, contactedBy: ID }).success).toBe(
      false,
    );
  });

  it('takes a daily lead limit from 1 to 10000 with the version read, and nothing else (task 23b)', () => {
    expect(SetLeadDailyCapRequestSchema.safeParse({ dailyCap: 120, version: 0 }).success).toBe(
      true,
    );
    expect(SetLeadDailyCapRequestSchema.safeParse({ dailyCap: 10_000, version: 3 }).success).toBe(
      true,
    );
    for (const dailyCap of [0, -1, 10_001, 2.5, '120']) {
      expect(SetLeadDailyCapRequestSchema.safeParse({ dailyCap, version: 0 }).success).toBe(false);
    }
    expect(SetLeadDailyCapRequestSchema.safeParse({ dailyCap: 120 }).success).toBe(false);
    expect(
      SetLeadDailyCapRequestSchema.safeParse({ dailyCap: 120, version: 0, tenantId: ID }).success,
    ).toBe(false);
  });
});
