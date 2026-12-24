import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  AssignTicketRequestSchema,
  CaseHandedOverSchema,
  CloseTicketRequestSchema,
  HandOverCaseRequestSchema,
  ReferTicketRequestSchema,
  StaffTicketDetailSchema,
  StaffTicketPageSchema,
  TenantTicketParamsSchema,
  TicketMessageCreatedSchema,
  TicketReferredSchema,
  type CaseHandedOver,
  type StaffTicketDetail,
  type StaffTicketPage,
  type TicketMessageCreated,
  type TicketReferred,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentAuthorization,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  Idempotent,
  RequirePermission,
  RequireStepUp,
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
  SERVICES_KEY_STORE,
} from '../../safeguarding/api/safeguarding-tokens.js';
import type { StaffSeat } from '../application/helpdesk-access.js';
import {
  assignTicket,
  closeTicket,
  handOverCase,
  referTicket,
} from '../application/staff-steps.js';
import {
  addStaffMessage,
  listStaffTickets,
  readStaffTicket,
} from '../application/staff-tickets.js';
import {
  SMALL_BODY_BYTES,
  TEXT_BODY_LIMIT_BYTES,
  helpdeskCaller,
  helpdeskIdempotency,
} from './helpdesk-caller.js';
import {
  AddTicketMessageDto,
  ListTicketsQueryDto,
  TicketParamsDto,
  TicketTenantParamsDto,
} from './my-tickets.controller.js';

// The routes of the people who work tickets (Milestone 1 task 55; SRS
// CMS-SVC-02, OPS-09, REG-06). Support agents work their tenant's queue
// (`services.ticket.manage` on the path's tenant: the franchise's
// support_agent, or the HQ support agent on the HQ tenant); support
// specialists work only the sensitive cases routed to them
// (`services.sensitive_case.handle` on the HQ object, plus a current
// sensitive.case_access row). The database checks each code and the need
// to know again: a complaint about the caller's franchise, a sensitive case
// and another queue's ticket all answer 404. Every read writes its audit
// event, so reads run on the writer. A specialist's hand-over and closure
// need a fresh step-up. Answers are never cached.

/** Path of an agent's route on one ticket. */
export class TenantTicketParamsDto extends createZodDto(TenantTicketParamsSchema) {}
/** Body of an assignment. */
export class AssignTicketDto extends createZodDto(AssignTicketRequestSchema) {}
/** Body of a referral. */
export class ReferTicketDto extends createZodDto(ReferTicketRequestSchema) {}
/** Body of a staff closure. */
export class CloseTicketDto extends createZodDto(CloseTicketRequestSchema) {}
/** Body of a hand-over. */
export class HandOverCaseDto extends createZodDto(HandOverCaseRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SPECIALIST: StaffSeat = { role: 'specialist' };

/** A support agent's queue on the path's tenant. */
@Controller('tenants/:tenantId/support-tickets')
export class SupportTicketsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(SERVICES_ALERT_SINK) private readonly alert: AlertSink,
  ) {}

  @Get()
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The tenant's non-sensitive helpdesk queue, newest first (IDs and codes only)",
    status: 200,
    response: StaffTicketPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: TicketTenantParamsDto,
    @Query() query: ListTicketsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffTicketPage> {
    return listStaffTickets(
      this.api.writer,
      helpdeskCaller(principal, authorization),
      { role: 'agent', tenantId: params.tenantId },
      {
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
      },
    );
  }

  @Get(':ticketId')
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One ticket of the queue with its messages and history (audited)',
    status: 200,
    response: StaffTicketDetailSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: TenantTicketParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffTicketDetail> {
    return readStaffTicket(
      this.api.writer,
      this.keyStore,
      helpdeskCaller(principal, authorization),
      { role: 'agent', tenantId: params.tenantId },
      params.ticketId,
    );
  }

  @Post(':ticketId/messages')
  @Idempotent()
  @BodyLimit(TEXT_BODY_LIMIT_BYTES)
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reply on a ticket of the queue (the first reply starts the first-response timer)',
    status: 201,
    response: TicketMessageCreatedSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async addMessage(
    @Param() params: TenantTicketParamsDto,
    @Body() body: AddTicketMessageDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TicketMessageCreated>> {
    const added = await addStaffMessage(
      this.api.writer,
      this.keyStore,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      { role: 'agent', tenantId: params.tenantId },
      params.ticketId,
      body.text,
    );
    return idempotentResponse(added.outcome, added.body);
  }

  @Post(':ticketId/assignment')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Give a ticket of the queue to an agent of the same queue, or to nobody',
    status: 200,
    response: StaffTicketDetailSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async assign(
    @Param() params: TenantTicketParamsDto,
    @Body() body: AssignTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffTicketDetail>> {
    const assigned = await assignTicket(
      this.api.writer,
      this.keyStore,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      params.tenantId,
      params.ticketId,
      { assigneePersonId: body.assigneePersonId, rowVersion: body.rowVersion },
    );
    return idempotentResponse(assigned.outcome, assigned.body);
  }

  @Post(':ticketId/referral')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Refer a ticket to HQ, back to its franchise, or to a support specialist',
    status: 200,
    response: TicketReferredSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async refer(
    @Param() params: TenantTicketParamsDto,
    @Body() body: ReferTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TicketReferred>> {
    const referred = await referTicket(
      this.api.writer,
      this.alert,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      params.tenantId,
      params.ticketId,
      { to: body.to, rowVersion: body.rowVersion },
    );
    return idempotentResponse(referred.outcome, referred.body);
  }

  @Post(':ticketId/closure')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('services.ticket.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Close a ticket of the queue with an outcome of its kind',
    status: 200,
    response: StaffTicketDetailSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async close(
    @Param() params: TenantTicketParamsDto,
    @Body() body: CloseTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffTicketDetail>> {
    const closed = await closeTicket(
      this.api.writer,
      this.keyStore,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      { role: 'agent', tenantId: params.tenantId },
      params.ticketId,
      { outcome: body.outcome, rowVersion: body.rowVersion },
    );
    return idempotentResponse(closed.outcome, closed.body);
  }
}

/** A support specialist's sensitive cases: only those routed to them. */
@Controller('sensitive-cases')
export class SensitiveCasesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
  ) {}

  @Get()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'The sensitive cases routed to the caller, newest first (IDs and codes only)',
    status: 200,
    response: StaffTicketPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Query() query: ListTicketsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffTicketPage> {
    return listStaffTickets(this.api.writer, helpdeskCaller(principal, authorization), SPECIALIST, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
    });
  }

  @Get(':ticketId')
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One sensitive case routed to the caller, with its messages and history (audited)',
    status: 200,
    response: StaffTicketDetailSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: TicketParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffTicketDetail> {
    return readStaffTicket(
      this.api.writer,
      this.keyStore,
      helpdeskCaller(principal, authorization),
      SPECIALIST,
      params.ticketId,
    );
  }

  @Post(':ticketId/messages')
  @Idempotent()
  @BodyLimit(TEXT_BODY_LIMIT_BYTES)
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Reply on a sensitive case routed to the caller',
    status: 201,
    response: TicketMessageCreatedSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async addMessage(
    @Param() params: TicketParamsDto,
    @Body() body: AddTicketMessageDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<TicketMessageCreated>> {
    const added = await addStaffMessage(
      this.api.writer,
      this.keyStore,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      SPECIALIST,
      params.ticketId,
      body.text,
    );
    return idempotentResponse(added.outcome, added.body);
  }

  @Post(':ticketId/hand-over')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Hand a sensitive case to another current support specialist',
    status: 200,
    response: CaseHandedOverSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async handOver(
    @Param() params: TicketParamsDto,
    @Body() body: HandOverCaseDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<CaseHandedOver>> {
    const handed = await handOverCase(
      this.api.writer,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      params.ticketId,
      body.personId,
    );
    return idempotentResponse(handed.outcome, handed.body);
  }

  @Post(':ticketId/closure')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('services.sensitive_case.handle', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Close a sensitive case routed to the caller, with an outcome of its kind',
    status: 200,
    response: StaffTicketDetailSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async close(
    @Param() params: TicketParamsDto,
    @Body() body: CloseTicketDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffTicketDetail>> {
    const closed = await closeTicket(
      this.api.writer,
      this.keyStore,
      {
        caller: helpdeskCaller(principal, authorization),
        idempotency: helpdeskIdempotency(idempotency),
      },
      SPECIALIST,
      params.ticketId,
      { outcome: body.outcome, rowVersion: body.rowVersion },
    );
    return idempotentResponse(closed.outcome, closed.body);
  }
}
