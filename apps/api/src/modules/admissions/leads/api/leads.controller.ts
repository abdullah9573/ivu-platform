import { Body, Controller, Get, Header, Inject, Param, Post, Query } from '@nestjs/common';
import {
  CreateLeadRequestSchema,
  LeadFormSchema,
  LeadPageSchema,
  LeadParamsSchema,
  LeadSchema,
  LeadTenantParamsSchema,
  ListLeadsQuerySchema,
  RecordContactRequestSchema,
  WithdrawLeadConsentRequestSchema,
  type Lead,
  type LeadForm,
  type LeadPage,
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
import { checkDuplicateLead } from '../application/check-duplicate-lead.js';
import { createLead } from '../application/create-lead.js';
import type { LeadCaller } from '../application/lead-access.js';
import { leadForm, listLeads, readLead } from '../application/lead-reads.js';
import { stepLead } from '../application/step-lead.js';
import { withdrawLeadConsent } from '../application/withdraw-lead-consent.js';
import type { LeadStep } from '../domain/lead-rules.js';
import { ADMISSIONS_ALERT_SINK, ADMISSIONS_KEY_STORE } from './admissions-tokens.js';

// The franchise lead routes (Milestone 1 task 23; SRS OPS-02; threat model
// API-1, API-2, PG-12). Each declares `admissions.lead.manage` on the
// path's tenant (SEC-02; OpenFGA decides, 404 outside the caller's scope),
// strict request DTOs from @ivu/contracts and its response contract. Every
// POST needs an Idempotency-Key. Answers hold personal data of the
// franchise's own leads, so they are never cached.

/** Path of the tenant's leads. */
export class LeadTenantParamsDto extends createZodDto(LeadTenantParamsSchema) {}
/** Path of one lead. */
export class LeadParamsDto extends createZodDto(LeadParamsSchema) {}
/** Body of POST /v1/tenants/{tenantId}/leads. */
export class CreateLeadDto extends createZodDto(CreateLeadRequestSchema) {}
/** Body of POST /v1/tenants/{tenantId}/leads/{leadId}/contacted. */
export class RecordContactDto extends createZodDto(RecordContactRequestSchema) {}
/** Body of POST /v1/tenants/{tenantId}/leads/{leadId}/consent-withdrawal. */
export class WithdrawLeadConsentDto extends createZodDto(WithdrawLeadConsentRequestSchema) {}
/** Query of GET /v1/tenants/{tenantId}/leads. */
export class ListLeadsQueryDto extends createZodDto(ListLeadsQuerySchema) {}

/** A new lead: names, email, phone, codes and ids (API-4). */
const CREATE_BODY_LIMIT_BYTES = 4 * 1024;
/** Step and check requests carry no body. */
const EMPTY_BODY_LIMIT_BYTES = 256;
/** The first-contact evidence: a method code and a time. */
const CONTACT_BODY_LIMIT_BYTES = 512;

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The caller as the policy guard established it. */
export function leadCaller(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): LeadCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** The interceptor's idempotency request of a route marked @Idempotent(). */
export function idempotencyOf(request: IdempotencyRequest | undefined): IdempotencyRequest {
  if (request === undefined) throw new GuardResultMissingError('no idempotency request');
  return request;
}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;

/** The franchise lead routes, under the path's tenant. */
@Controller('tenants/:tenantId/leads')
export class LeadsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(ADMISSIONS_ALERT_SINK) private readonly alert: AlertSink,
  ) {}

  @Get()
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The franchise's leads, newest first (keyset pages); no email, phone masked",
    status: 200,
    response: LeadPageSchema,
    errors: [403, 404, 503],
  })
  async list(
    @Param() params: LeadTenantParamsDto,
    @Query() query: ListLeadsQueryDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LeadPage> {
    return listLeads(
      this.api.reader,
      this.keyStore,
      leadCaller(principal, authorization),
      params.tenantId,
      {
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { beforeId: decodeIdCursor(query.cursor) }),
        ...(query.status === undefined ? {} : { status: query.status }),
      },
    );
  }

  @Get('form')
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'What the add-lead form offers: the catalog entries and the consent notice to show',
    status: 200,
    response: LeadFormSchema,
    errors: [403, 404, 503],
  })
  async form(
    @Param() params: LeadTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<LeadForm> {
    return leadForm(this.api.reader, leadCaller(principal, authorization), params.tenantId);
  }

  @Post()
  @Idempotent()
  @BodyLimit(CREATE_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Add a lead with the person's recorded consent (refused while the franchise may not recruit; daily cap)",
    status: 201,
    response: LeadSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Param() params: LeadTenantParamsDto,
    @Body() body: CreateLeadDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    const created = await createLead(this.api.writer, this.keyStore, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      idempotency: idempotencyOf(idempotency),
      body,
    });
    return idempotentResponse(created.outcome, created.lead);
  }

  @Get(':leadId')
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One lead of the franchise; another franchise’s lead answers 404',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: LeadParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Lead> {
    return readLead(
      this.api.reader,
      this.keyStore,
      leadCaller(principal, authorization),
      params.tenantId,
      params.leadId,
    );
  }

  @Post(':leadId/contacted')
  @Idempotent()
  @BodyLimit(CONTACT_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record the first contact with a new lead (method and time; rate-limited); the duplicate check runs automatically',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async contacted(
    @Param() params: LeadParamsDto,
    @Body() body: RecordContactDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    return this.step(params, 'contacted', principal, authorization, idempotency, body);
  }

  @Post(':leadId/qualified')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Mark a contacted lead as qualified',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 409, 503],
  })
  async qualified(
    @Param() params: LeadParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    return this.step(params, 'qualified', principal, authorization, idempotency);
  }

  @Post(':leadId/lost')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Close an open lead as lost',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 409, 503],
  })
  async lost(
    @Param() params: LeadParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    return this.step(params, 'lost', principal, authorization, idempotency);
  }

  @Post(':leadId/consent-withdrawal')
  @Idempotent()
  @BodyLimit(CONTACT_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record that the person withdrew their consent to be contacted; an open lead is closed as lost (no more contact or duplicate checks)',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async withdrawConsent(
    @Param() params: LeadParamsDto,
    @Body() body: WithdrawLeadConsentDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    const withdrawn = await withdrawLeadConsent(this.api.writer, this.keyStore, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      leadId: params.leadId,
      idempotency: idempotencyOf(idempotency),
      body,
    });
    return idempotentResponse(withdrawn.outcome, withdrawn.lead);
  }

  @Post(':leadId/check-duplicate')
  @Idempotent()
  @BodyLimit(EMPTY_BODY_LIMIT_BYTES)
  @RequirePermission('admissions.lead.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Check a contacted lead against other franchises: only duplicate or not and a dispute id (rate-limited)',
    status: 200,
    response: LeadSchema,
    errors: [403, 404, 409, 503],
  })
  async checkDuplicate(
    @Param() params: LeadParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Lead>> {
    const checked = await checkDuplicateLead(this.api.writer, this.keyStore, this.alert, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      leadId: params.leadId,
      idempotency: idempotencyOf(idempotency),
    });
    return idempotentResponse(checked.outcome, checked.lead);
  }

  private async step(
    params: LeadParamsDto,
    step: LeadStep,
    principal: Principal | undefined,
    authorization: RequestAuthorization | undefined,
    idempotency: IdempotencyRequest | undefined,
    contact?: RecordContactDto,
  ): Promise<IdempotentResponse<Lead>> {
    const stepped = await stepLead(this.api.writer, this.keyStore, this.alert, {
      caller: leadCaller(principal, authorization),
      tenantId: params.tenantId,
      leadId: params.leadId,
      step,
      ...(contact === undefined ? {} : { contact }),
      idempotency: idempotencyOf(idempotency),
    });
    return idempotentResponse(stepped.outcome, stepped.lead);
  }
}
