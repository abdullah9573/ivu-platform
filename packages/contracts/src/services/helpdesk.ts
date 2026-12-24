import * as z from 'zod';
import { PageQuerySchema, pageSchema } from '../common/pagination.js';

// The helpdesk (Milestone 1 task 55; SRS CMS-SVC-02 "helpdesk tickets,
// accessibility requests, complaints and counseling referrals; route
// sensitive case to authorized specialist", NFR-06, OPS-09 "service-level
// timers; route critical cases to HQ", REG-06 "accessible complaints/appeals
// for each franchise"; database design D15; decision log 2026-12-26).
//
// Requesters (franchise staff on their tenant, applicants in self scope):
// - POST /v1/tenants/{tenantId}/tickets          open (`services.ticket.create`).
// - POST /v1/me/tickets                          open, applicant client.
// - GET  /v1/me/tickets[/{ticketId}]             one's own tickets.
// - POST /v1/me/tickets/{ticketId}/messages      reply on one's own ticket.
// - POST /v1/me/tickets/{ticketId}/withdrawal    withdraw one's own ticket.
// Support agents (`services.ticket.manage`, the franchise's or HQ's queue):
// - GET  /v1/tenants/{tenantId}/support-tickets[/{ticketId}]
// - POST .../{ticketId}/messages, /assignment, /referral, /closure
// Support specialists (`services.sensitive_case.handle`, HQ; only the
// sensitive cases routed to them):
// - GET  /v1/sensitive-cases[/{ticketId}]
// - POST /v1/sensitive-cases/{ticketId}/messages, /hand-over, /closure
//
// Every text is stored only as an envelope under the ticket's own key and
// never reaches audit, outbox, logs or notifications.

const UUID = z.uuid();

/**
 * Text a person types: 1 to 4000 characters, no control characters except
 * line breaks and tabs (the safeguarding rule, task 45).
 */
const TICKET_TEXT = z
  .string()
  .min(1)
  .max(4000)
  .regex(/^(?:[^\p{Cc}]|[\n\r\t])+$/u);

/** What a ticket is. */
export const TicketKindSchema = z.enum([
  'support',
  'accessibility',
  'complaint',
  'appeal',
  'counselling_referral',
]);

/** The topic codes of each kind (the database holds the same lists). */
export const TICKET_TOPICS = {
  support: ['account_access', 'application', 'fees_and_payments', 'technical', 'learning', 'other'],
  accessibility: [
    'application_process',
    'learning_materials',
    'assessment_arrangements',
    'assistive_technology',
    'physical_access',
    'other',
  ],
  complaint: [
    'service',
    'staff_conduct',
    'teaching',
    'fees_and_refunds',
    'discrimination',
    'other',
  ],
  appeal: ['complaint_outcome'],
  counselling_referral: ['wellbeing', 'academic_stress', 'personal', 'other'],
} as const satisfies Record<z.infer<typeof TicketKindSchema>, readonly string[]>;

/** Every topic code. */
export const TicketTopicSchema = z.enum([...new Set(Object.values(TICKET_TOPICS).flat())] as [
  string,
  ...string[],
]);

/** The requester's urgency; `critical` goes to HQ at once (OPS-09). */
export const TicketPrioritySchema = z.enum(['critical', 'high', 'standard']);

/** Where a ticket stands. */
export const TicketStatusSchema = z.enum(['open', 'in_progress', 'closed']);

/** How a ticket ended (`withdrawn` only by its requester). */
export const TicketOutcomeSchema = z.enum([
  'resolved',
  'not_resolved',
  'upheld',
  'partly_upheld',
  'not_upheld',
  'accommodation_agreed',
  'accommodation_declined',
  'referred_to_counselling',
  'referred_externally',
  'support_provided',
  'withdrawn',
]);

/** Path of the routes on a tenant. */
export const TicketTenantParamsSchema = z.strictObject({ tenantId: UUID });
/** Path of an agent's route on one ticket. */
export const TenantTicketParamsSchema = z.strictObject({ tenantId: UUID, ticketId: UUID });
/** Path of a requester's or specialist's route on one ticket. */
export const TicketParamsSchema = z.strictObject({ ticketId: UUID });

/** Body of POST /v1/tenants/{tenantId}/tickets and POST /v1/me/tickets. */
export const OpenTicketRequestSchema = z
  .strictObject({
    kind: TicketKindSchema,
    topic: TicketTopicSchema,
    priority: TicketPrioritySchema,
    /** What the requester needs, in their words. */
    description: TICKET_TEXT,
    /**
     * Only the support specialist should see it (accessibility requests and
     * counselling referrals always are).
     */
    sensitive: z.boolean().optional(),
    /**
     * A complaint about the requester's own franchise: it goes to HQ and the
     * franchise never sees it (REG-06).
     */
    aboutMyFranchise: z.boolean().optional(),
    /** An appeal names the requester's own closed complaint. */
    appealOfTicketId: UUID.optional(),
  })
  .superRefine((body, context) => {
    if (!(TICKET_TOPICS[body.kind] as readonly string[]).includes(body.topic)) {
      context.addIssue({ code: 'custom', message: 'unknown topic for the kind', path: ['topic'] });
    }
    if (body.aboutMyFranchise === true && body.kind !== 'complaint') {
      context.addIssue({
        code: 'custom',
        message: 'only a complaint is about the franchise',
        path: ['aboutMyFranchise'],
      });
    }
    if ((body.kind === 'appeal') !== (body.appealOfTicketId !== undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'an appeal, and only an appeal, names the complaint',
        path: ['appealOfTicketId'],
      });
    }
  });

/** One message as its requester sees it: never which member of staff wrote it. */
export const MyTicketMessageSchema = z.strictObject({
  id: UUID,
  from: z.enum(['requester', 'staff']),
  /** Null once the ticket's key was destroyed under its retention rule (task 67c, D14). */
  text: TICKET_TEXT.nullable(),
  createdAt: z.iso.datetime(),
});

/** The service-level timers (OPS-09). */
const TIMERS = {
  firstResponseDueAt: z.iso.datetime(),
  resolutionDueAt: z.iso.datetime(),
  firstRespondedAt: z.iso.datetime().nullable(),
};

/** One of the requester's own tickets. */
export const MyTicketSummarySchema = z.strictObject({
  id: UUID,
  /** Where it was raised: HQ for a complaint about the franchise and for an appeal. */
  tenantId: UUID,
  kind: TicketKindSchema,
  topic: TicketTopicSchema,
  priority: TicketPrioritySchema,
  status: TicketStatusSchema,
  sensitive: z.boolean(),
  outcome: TicketOutcomeSchema.nullable(),
  createdAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  rowVersion: z.int().min(1),
  ...TIMERS,
});

/** A page of the requester's own tickets. */
export const MyTicketPageSchema = pageSchema(MyTicketSummarySchema);

/** One own ticket with its messages. */
export const MyTicketDetailSchema = MyTicketSummarySchema.extend({
  appealOfTicketId: UUID.nullable(),
  messages: z.array(MyTicketMessageSchema).min(1).max(200),
});

/** Body of a new message. */
export const AddTicketMessageRequestSchema = z.strictObject({ text: TICKET_TEXT });

/** Answer of a new message: its id. */
export const TicketMessageCreatedSchema = z.strictObject({ id: UUID, ticketId: UUID });

/** Body of POST /v1/me/tickets/{ticketId}/withdrawal. */
export const WithdrawTicketRequestSchema = z.strictObject({ rowVersion: z.int().min(1) });

/** One ticket in an agent's queue or a specialist's cases: IDs and codes only. */
export const StaffTicketSummarySchema = z.strictObject({
  id: UUID,
  tenantId: UUID,
  /** Whose agents handle it: the franchise or HQ. */
  handlingTenantId: UUID,
  kind: TicketKindSchema,
  topic: TicketTopicSchema,
  priority: TicketPrioritySchema,
  status: TicketStatusSchema,
  sensitive: z.boolean(),
  /** The franchise a complaint or appeal is about (shown at HQ only). */
  aboutTenantId: UUID.nullable(),
  assignedToPersonId: UUID.nullable(),
  outcome: TicketOutcomeSchema.nullable(),
  createdAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  rowVersion: z.int().min(1),
  ...TIMERS,
});

/** A page of staff tickets. */
export const StaffTicketPageSchema = pageSchema(StaffTicketSummarySchema);

/** One message as staff see it. */
export const StaffTicketMessageSchema = z.strictObject({
  id: UUID,
  authorPersonId: UUID,
  authorRole: z.enum(['requester', 'staff']),
  /** Null once the ticket's key was destroyed under its retention rule (task 67c, D14). */
  text: TICKET_TEXT.nullable(),
  createdAt: z.iso.datetime(),
});

/** One step of a ticket's append-only history (codes and IDs only). */
export const TicketHistoryEntrySchema = z.strictObject({
  id: UUID,
  event: z.enum([
    'opened',
    'message_added',
    'assigned',
    'unassigned',
    'referred',
    'escalated',
    'routed',
    'routing_waiting',
    'handed_over',
    'access_ended',
    'closed',
  ]),
  /** Who acted; null for the automatic routing. */
  actorPersonId: UUID.nullable(),
  /** The agent or specialist an assignment, routing or hand-over names. */
  personId: UUID.nullable(),
  /** A code: the referral's destination, the outcome, the routing reason. */
  reasonCode: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .nullable(),
  createdAt: z.iso.datetime(),
});

/** One ticket the caller works, with its messages and history. */
export const StaffTicketDetailSchema = StaffTicketSummarySchema.extend({
  requesterPersonId: UUID,
  appealOfTicketId: UUID.nullable(),
  messages: z.array(StaffTicketMessageSchema).min(1).max(200),
  history: z.array(TicketHistoryEntrySchema).max(1000),
});

/** Body of POST .../{ticketId}/assignment: an agent of the same queue, or nobody. */
export const AssignTicketRequestSchema = z.strictObject({
  assigneePersonId: UUID.nullable(),
  rowVersion: z.int().min(1),
});

/** Body of POST .../{ticketId}/referral. */
export const ReferTicketRequestSchema = z.strictObject({
  /** HQ, back to the ticket's franchise, or a support specialist (for good). */
  to: z.enum(['hq', 'franchise', 'specialist']),
  rowVersion: z.int().min(1),
});

/** Answer of a referral: the agent may no longer see the ticket, so only where it went. */
export const TicketReferredSchema = z.strictObject({
  ticketId: UUID,
  to: z.enum(['hq', 'franchise', 'specialist']),
});

/** Body of a staff closure: an outcome of the ticket's kind, never `withdrawn`. */
export const CloseTicketRequestSchema = z.strictObject({
  outcome: TicketOutcomeSchema.exclude(['withdrawn']),
  rowVersion: z.int().min(1),
});

/** Body of POST /v1/sensitive-cases/{ticketId}/hand-over. */
export const HandOverCaseRequestSchema = z.strictObject({
  /** Another current support specialist. */
  personId: UUID,
});

/** Answer of a hand-over: the case now sits with the named specialist only. */
export const CaseHandedOverSchema = z.strictObject({ ticketId: UUID, personId: UUID });

/** Query of the ticket lists (newest first, keyset pages). */
export const ListTicketsQuerySchema = PageQuerySchema;

/** What a ticket is. */
export type TicketKind = z.infer<typeof TicketKindSchema>;
/** A topic code. */
export type TicketTopic = z.infer<typeof TicketTopicSchema>;
/** A ticket's urgency. */
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;
/** Where a ticket stands. */
export type TicketStatus = z.infer<typeof TicketStatusSchema>;
/** How a ticket ended. */
export type TicketOutcome = z.infer<typeof TicketOutcomeSchema>;
/** Body of a new ticket. */
export type OpenTicketRequest = z.infer<typeof OpenTicketRequestSchema>;
/** One message as the requester sees it. */
export type MyTicketMessage = z.infer<typeof MyTicketMessageSchema>;
/** One of the requester's own tickets. */
export type MyTicketSummary = z.infer<typeof MyTicketSummarySchema>;
/** A page of the requester's own tickets. */
export type MyTicketPage = z.infer<typeof MyTicketPageSchema>;
/** One own ticket with its messages. */
export type MyTicketDetail = z.infer<typeof MyTicketDetailSchema>;
/** Body of a new message. */
export type AddTicketMessageRequest = z.infer<typeof AddTicketMessageRequestSchema>;
/** Answer of a new message. */
export type TicketMessageCreated = z.infer<typeof TicketMessageCreatedSchema>;
/** Body of a withdrawal. */
export type WithdrawTicketRequest = z.infer<typeof WithdrawTicketRequestSchema>;
/** One staff ticket summary. */
export type StaffTicketSummary = z.infer<typeof StaffTicketSummarySchema>;
/** A page of staff tickets. */
export type StaffTicketPage = z.infer<typeof StaffTicketPageSchema>;
/** One message as staff see it. */
export type StaffTicketMessage = z.infer<typeof StaffTicketMessageSchema>;
/** One history entry. */
export type TicketHistoryEntry = z.infer<typeof TicketHistoryEntrySchema>;
/** One ticket the caller works. */
export type StaffTicketDetail = z.infer<typeof StaffTicketDetailSchema>;
/** Body of an assignment. */
export type AssignTicketRequest = z.infer<typeof AssignTicketRequestSchema>;
/** Body of a referral. */
export type ReferTicketRequest = z.infer<typeof ReferTicketRequestSchema>;
/** Answer of a referral. */
export type TicketReferred = z.infer<typeof TicketReferredSchema>;
/** Answer of a hand-over. */
export type CaseHandedOver = z.infer<typeof CaseHandedOverSchema>;
/** Body of a staff closure. */
export type CloseTicketRequest = z.infer<typeof CloseTicketRequestSchema>;
/** Body of a hand-over. */
export type HandOverCaseRequest = z.infer<typeof HandOverCaseRequestSchema>;
/** Query of the ticket lists. */
export type ListTicketsQuery = z.infer<typeof ListTicketsQuerySchema>;
