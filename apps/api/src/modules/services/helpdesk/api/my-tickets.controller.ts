import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  AddTicketMessageRequestSchema,
  ListTicketsQuerySchema,
  MyTicketDetailSchema,
  MyTicketPageSchema,
  OpenTicketRequestSchema,
  TicketMessageCreatedSchema,
  TicketParamsSchema,
  TicketTenantParamsSchema,
  WithdrawTicketRequestSchema,
  type MyTicketDetail,
  type MyTicketPage,
  type OpenTicketRequest,
  type TicketMessageCreated,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  RequirePermission,
  SelfPermission,
  decodeIdCursor,
  idempotentResponse,
  type AlertSink,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import {
  SERVICES_ALERT_SINK,
  SERVICES_APPLICANT_CLIENT_IDS,
  SERVICES_KEY_STORE,
} from '../../safeguarding/api/safeguarding-tokens.js';
import type { OpenTicketInput } from '../application/helpdesk-access.js';
import {
  addMyTicketMessage,
  listMyTickets,
  readMyTicket,
  withdrawMyTicket,
} from '../application/my-tickets.js';
import { openApplicantTicket, openStaffTicket } from '../application/open-ticket.js';
import {
  SMALL_BODY_BYTES,
  TEXT_BODY_LIMIT_BYTES,
  helpdeskCaller,
  helpdeskIdempotency,
  selfPerson,
} from './helpdesk-caller.js';

// The requester's helpdesk routes (Milestone 1 task 55; SRS CMS-SVC-02,
// NFR-06, REG-06). Franchise staff open a ticket on their tenant
// (`services.ticket.create`, checked again in the database on the verified
// membership); a signed-in applicant opens one through the applicant client
// (Decisions 13) and the database decides the tenant. Everyone reads,
// answers and withdraws only their own tickets under /v1/me/tickets (a self
// rule; the database matches the signed-in person). Answers are never cached.
// A signed-in student opens one through the same applicant-client route
// (Milestone 2 task 2): the database sends it to the student's current
// franchise, and a complaint about that franchise to HQ.

/** Path of the staff route. */
export class TicketTenantParamsDto extends createZodDto(TicketTenantParamsSchema) {}
/** Path of an own ticket. */
export class TicketParamsDto extends createZodDto(TicketParamsSchema) {}
/** Body of a new ticket. */
export class OpenTicketDto extends createZodDto(OpenTicketRequestSchema) {}
/** Body of a new message. */
export class AddTicketMessageDto extends createZodDto(AddTicketMessageRequestSchema) {}
/** Body of a withdrawal. */
export class WithdrawTicketDto extends createZodDto(WithdrawTicketRequestSchema) {}
/** Query of the ticket lists. */
export class ListTicketsQueryDto extends createZodDto(ListTicketsQuerySchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

function inputOf(body: OpenTicketRequest): OpenTicketInput {
  return {
    kind: body.kind,
    topic: body.topic,
    priority: body.priority,
    description: body.description,
    ...(body.sensitive === undefined ? {} : { sensitive: body.sensitive }),
    ...(body.aboutMyFranchise === undefined ? {} : { aboutMyFranchise: body.aboutMyFranchise }),
    ...(body.appealOfTicketId === undefined ? {} : { appealOfTicketId: body.appealOfTicketId }),
  };
}

/** Franchise staff open a ticket on their tenant. */
@Controller('tenants/:tenantId/tickets')
export class StaffTicketRequestsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(SERVICES_ALERT_SINK) private readonly alert: AlertSink,
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(TEXT_BODY_LIMIT_BYTES)
  @RequirePermission('services.ticket.create', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Open a helpdesk ticket, accessibility request, complaint, appeal or counselling referral',
    status: 201,
    response: MyTicketDetailSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async open(
    @Param() params: TicketTenantParamsDto,
    @Body() body: OpenTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<MyTicketDetail>> {
    const opened = await openStaffTicket(
      this.api.writer,
      this.keyStore,
      this.alert,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      params.tenantId,
      inputOf(body),
    );
    return idempotentResponse(opened.outcome, opened.body);
  }
}

/** The requester's own tickets. */
@Controller('me/tickets')
export class MyTicketsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(SERVICES_ALERT_SINK) private readonly alert: AlertSink,
    @Inject(SERVICES_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
  ) {}

  @Post()
  @Idempotent()
  @BodyLimit(TEXT_BODY_LIMIT_BYTES)
  @SelfPermission('services.self.ticket')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Open a ticket as a student or applicant; it goes to the student's franchise or the application's, or to HQ without one",
    status: 201,
    response: MyTicketDetailSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async open(
    @Body() body: OpenTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<MyTicketDetail>> {
    const person = selfPerson(principal);
    // Applicants sign in through the applicant client (Decisions 13); staff
    // open tickets on their tenant instead.
    if (!this.applicantClients.includes(person.clientId)) {
      throw new ForbiddenException({ code: 'services.applicant_client_required' });
    }
    const opened = await openApplicantTicket(
      this.api.writer,
      this.keyStore,
      this.alert,
      { personId: person.personId, idempotency: helpdeskIdempotency(idempotency) },
      inputOf(body),
    );
    return idempotentResponse(opened.outcome, opened.body);
  }

  @Get()
  @SelfPermission('services.self.ticket')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The caller's own tickets, newest first",
    status: 200,
    response: MyTicketPageSchema,
    errors: [403, 503],
  })
  async list(
    @Query() query: ListTicketsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<MyTicketPage> {
    // The writer: the read writes its audit event (D15).
    return listMyTickets(this.api.writer, selfPerson(principal).personId, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':ticketId')
  @SelfPermission('services.self.ticket')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "One of the caller's own tickets with its messages",
    status: 200,
    response: MyTicketDetailSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: TicketParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<MyTicketDetail> {
    return readMyTicket(
      this.api.writer,
      this.keyStore,
      selfPerson(principal).personId,
      params.ticketId,
    );
  }

  @Post(':ticketId/messages')
  @Idempotent()
  @BodyLimit(TEXT_BODY_LIMIT_BYTES)
  @SelfPermission('services.self.ticket')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Add a message to one of the caller's own open tickets",
    status: 201,
    response: TicketMessageCreatedSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async addMessage(
    @Param() params: TicketParamsDto,
    @Body() body: AddTicketMessageDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TicketMessageCreated>> {
    const added = await addMyTicketMessage(
      this.api.writer,
      this.keyStore,
      { personId: selfPerson(principal).personId, idempotency: helpdeskIdempotency(idempotency) },
      params.ticketId,
      body.text,
    );
    return idempotentResponse(added.outcome, added.body);
  }

  @Post(':ticketId/withdrawal')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @SelfPermission('services.self.ticket')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "Withdraw one of the caller's own open tickets",
    status: 200,
    response: MyTicketDetailSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async withdraw(
    @Param() params: TicketParamsDto,
    @Body() body: WithdrawTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<MyTicketDetail>> {
    const withdrawn = await withdrawMyTicket(
      this.api.writer,
      this.keyStore,
      { personId: selfPerson(principal).personId, idempotency: helpdeskIdempotency(idempotency) },
      params.ticketId,
      body.rowVersion,
    );
    return idempotentResponse(withdrawn.outcome, withdrawn.body);
  }
}
