import {
  CloseTicketRequestSchema,
  MyTicketMessageSchema,
  OpenTicketRequestSchema,
  TICKET_TOPICS,
} from '../index.js';

// The helpdesk contracts (Milestone 1 task 55; CMS-SVC-02, REG-06; threat
// model API-1): field caps, a topic of the kind's own list, no free field a
// client could use to pick a tenant, a handler or a requester, and the
// requester's view never names the member of staff who wrote.

const ID = '019b2a00-0000-7000-8000-000000000001';
const NOW = '2026-12-26T12:00:00.000Z';

const base = {
  kind: 'support',
  topic: 'technical',
  priority: 'standard',
  description: 'Example question.\nSecond line.',
} as const;

describe('helpdesk contracts (Milestone 1 task 55)', () => {
  it('accepts a ticket and refuses an over-long or control-character text', () => {
    expect(OpenTicketRequestSchema.safeParse(base).success).toBe(true);
    expect(
      OpenTicketRequestSchema.safeParse({ ...base, description: 'x'.repeat(4001) }).success,
    ).toBe(false);
    expect(
      OpenTicketRequestSchema.safeParse({ ...base, description: 'Example\u0000text' }).success,
    ).toBe(false);
  });

  it('keeps each topic to its kind and the franchise flag to complaints', () => {
    expect(OpenTicketRequestSchema.safeParse({ ...base, topic: 'staff_conduct' }).success).toBe(
      false,
    );
    expect(
      OpenTicketRequestSchema.safeParse({ ...base, kind: 'complaint', topic: 'service' }).success,
    ).toBe(true);
    expect(OpenTicketRequestSchema.safeParse({ ...base, aboutMyFranchise: true }).success).toBe(
      false,
    );
    expect(
      OpenTicketRequestSchema.safeParse({
        ...base,
        kind: 'complaint',
        topic: 'service',
        aboutMyFranchise: true,
      }).success,
    ).toBe(true);
    for (const [kind, topics] of Object.entries(TICKET_TOPICS)) {
      expect(topics.length).toBeGreaterThan(0);
      expect(new Set(topics).size).toBe(topics.length);
      expect(kind).toMatch(/^[a-z_]+$/);
    }
  });

  it('asks an appeal, and only an appeal, to name its complaint', () => {
    const appeal = { ...base, kind: 'appeal', topic: 'complaint_outcome' } as const;
    expect(OpenTicketRequestSchema.safeParse(appeal).success).toBe(false);
    expect(OpenTicketRequestSchema.safeParse({ ...appeal, appealOfTicketId: ID }).success).toBe(
      true,
    );
    expect(OpenTicketRequestSchema.safeParse({ ...base, appealOfTicketId: ID }).success).toBe(
      false,
    );
  });

  it('refuses a field that would let the client pick a tenant, handler or requester', () => {
    for (const extra of [{ tenantId: ID }, { assigneePersonId: ID }, { personId: ID }]) {
      expect(OpenTicketRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });

  it('lets staff close with an outcome but never withdraw', () => {
    expect(CloseTicketRequestSchema.safeParse({ outcome: 'resolved', rowVersion: 1 }).success).toBe(
      true,
    );
    expect(
      CloseTicketRequestSchema.safeParse({ outcome: 'withdrawn', rowVersion: 1 }).success,
    ).toBe(false);
  });

  it('never names the member of staff in the requester view', () => {
    const message = { id: ID, from: 'staff', text: 'Example reply.', createdAt: NOW };
    expect(MyTicketMessageSchema.safeParse(message).success).toBe(true);
    expect(MyTicketMessageSchema.safeParse({ ...message, authorPersonId: ID }).success).toBe(false);
  });
});
