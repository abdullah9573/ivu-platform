import { Body, Controller, Get, Header, Inject, Param, Post } from '@nestjs/common';
import {
  AddTenantDomainRequestSchema,
  ApproveTeachOutPlanRequestSchema,
  CreateTeachOutPlanRequestSchema,
  DecideFundingCheckRequestSchema,
  FundingCheckParamsSchema,
  OnboardingSchema,
  OnboardingTaskParamsSchema,
  OnboardingTenantParamsSchema,
  RecordOnboardingTaskRequestSchema,
  RecordStaffCheckRequestSchema,
  StaffCheckListSchema,
  SubmitFundingCheckRequestSchema,
  TeachOutPlanParamsSchema,
  TenantDomainParamsSchema,
  type Onboarding,
  type StaffCheckList,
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
  RequireStepUp,
  idempotentResponse,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import { decideFundingCheck, submitFundingCheck } from '../application/funding-checks.js';
import { recordOnboardingTask } from '../application/onboarding-checklist.js';
import { readOnboarding } from '../application/onboarding-view.js';
import { approveTeachOutPlan, createTeachOutPlan } from '../application/teach-out-plans.js';
import {
  addTenantDomain,
  revokeTenantDomain,
  verifyTenantDomain,
} from '../application/tenant-domains.js';
import type { OnboardingCaller, OnboardingWrite } from '../application/onboarding-common.js';
import { listStaffChecks, recordStaffCheck } from '../application/staff-checks.js';
import type { DomainVerifier } from '../domain/domain-verifier.js';

// A franchise's onboarding (Milestone 1 task 21; FMS-07, OPS-05, REG-06,
// HEF-12). Every onboarding route checks `franchise.lifecycle.activate`
// (franchise_director, HQ, inherits down) on the franchise tenant in the
// path (404 outside the caller's subtree, rule "Tenant in the path"),
// except checking funding evidence and its read, which check
// `franchise.funding.check` (hq_finance_approver: HQ finance checks the
// funding, owner decision 2026-12-23); the database keeps writes to
// callers whose scope holds HQ. Approving a plan and deciding funding need
// a fresh second-factor sign-in. Staff checks
// check `core.membership.manage` on the tenant (the franchise's staff
// admins and HQ staff admins, OPS-05). State-changing routes need an
// Idempotency-Key.

/** The TXT lookups of domain verification (DnsDomainVerifier in production). */
export const DOMAIN_VERIFIER = Symbol('DOMAIN_VERIFIER');

/** Path of the onboarding and staff-check routes. */
export class OnboardingTenantParamsDto extends createZodDto(OnboardingTenantParamsSchema) {}
/** Path of one checklist item. */
export class OnboardingTaskParamsDto extends createZodDto(OnboardingTaskParamsSchema) {}
/** Path of one domain. */
export class TenantDomainParamsDto extends createZodDto(TenantDomainParamsSchema) {}
/** Path of one plan. */
export class TeachOutPlanParamsDto extends createZodDto(TeachOutPlanParamsSchema) {}
/** Path of one funding check. */
export class FundingCheckParamsDto extends createZodDto(FundingCheckParamsSchema) {}
/** Body of a checklist entry. */
export class RecordOnboardingTaskDto extends createZodDto(RecordOnboardingTaskRequestSchema) {}
/** Body of a new domain. */
export class AddTenantDomainDto extends createZodDto(AddTenantDomainRequestSchema) {}
/** Body of a new plan. */
export class CreateTeachOutPlanDto extends createZodDto(CreateTeachOutPlanRequestSchema) {}
/** Body of a plan approval. */
export class ApproveTeachOutPlanDto extends createZodDto(ApproveTeachOutPlanRequestSchema) {}
/** Body of a funding submission. */
export class SubmitFundingCheckDto extends createZodDto(SubmitFundingCheckRequestSchema) {}
/** Body of a funding decision. */
export class DecideFundingCheckDto extends createZodDto(DecideFundingCheckRequestSchema) {}
/** Body of a staff check. */
export class RecordStaffCheckDto extends createZodDto(RecordStaffCheckRequestSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 2048;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The caller from the guards' results. */
export function onboardingCallerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): OnboardingCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

/** A write from the guards' and interceptor's results. */
export function onboardingWriteOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
  tenantId: string,
): OnboardingWrite {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: onboardingCallerOf(principal, authorization), tenantId, idempotency };
}

/** HQ's routes on a franchise's onboarding. */
@Controller('tenants/:tenantId/onboarding')
export class OnboardingController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(DOMAIN_VERIFIER) private readonly verifier: DomainVerifier,
  ) {}

  @Get()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'The onboarding checklist, domains, teach-out plans and funding, and what activation still needs',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: OnboardingTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Onboarding> {
    return readOnboarding(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Get('funding-review')
  @RequirePermission('franchise.funding.check', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'The same onboarding view for HQ finance, who check the teach-out funding evidence (Decisions 37)',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 503],
  })
  readForFundingReview(
    @Param() params: OnboardingTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<Onboarding> {
    return readOnboarding(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post('tasks/:code')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record a checklist entry: done, not applicable where allowed, or reopened',
    status: 201,
    response: OnboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async recordTask(
    @Param() params: OnboardingTaskParamsDto,
    @Body() body: RecordOnboardingTaskDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const recorded = await recordOnboardingTask(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.code,
      body,
    );
    return idempotentResponse(recorded.outcome, recorded.onboarding);
  }

  @Post('domains')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Add an authorized domain; it stays pending until its TXT record proves control',
    status: 201,
    response: OnboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async addDomain(
    @Param() params: OnboardingTenantParamsDto,
    @Body() body: AddTenantDomainDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const added = await addTenantDomain(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      body,
    );
    return idempotentResponse(added.outcome, added.onboarding);
  }

  @Post('domains/:domainId/verify')
  @Idempotent()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Verify a pending domain by its `_ivu-verification` TXT record',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async verifyDomain(
    @Param() params: TenantDomainParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const verified = await verifyTenantDomain(
      this.api.writer,
      this.verifier,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.domainId,
    );
    return idempotentResponse(verified.outcome, verified.onboarding);
  }

  @Post('domains/:domainId/revoke')
  @Idempotent()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Revoke a domain; the name is free for another franchise',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async revokeDomain(
    @Param() params: TenantDomainParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const revoked = await revokeTenantDomain(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.domainId,
    );
    return idempotentResponse(revoked.outcome, revoked.onboarding);
  }

  @Post('teach-out-plans')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Prepare a teach-out plan version from a checked plan document; HQ is the successor',
    status: 201,
    response: OnboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async createPlan(
    @Param() params: OnboardingTenantParamsDto,
    @Body() body: CreateTeachOutPlanDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const created = await createTeachOutPlan(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      body,
    );
    return idempotentResponse(created.outcome, created.onboarding);
  }

  @Post('teach-out-plans/:planId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Approve a draft plan as a second person; the preparer never approves',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async approvePlan(
    @Param() params: TeachOutPlanParamsDto,
    @Body() body: ApproveTeachOutPlanDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const approved = await approveTeachOutPlan(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.planId,
      body,
    );
    return idempotentResponse(approved.outcome, approved.onboarding);
  }

  @Post('teach-out-plans/:planId/funding-checks')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Submit the teach-out funding HQ holds: instrument, amount, the two costs and a checked bank letter or escrow statement',
    status: 201,
    response: OnboardingSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async submitFunding(
    @Param() params: TeachOutPlanParamsDto,
    @Body() body: SubmitFundingCheckDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const submitted = await submitFundingCheck(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.planId,
      body,
    );
    return idempotentResponse(submitted.outcome, submitted.onboarding);
  }

  @Post('teach-out-plans/:planId/funding-checks/:checkId/decide')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.funding.check', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Check submitted funding evidence as HQ finance, never the submitter: sufficient, shortfall or evidence rejected',
    status: 200,
    response: OnboardingSchema,
    errors: [403, 404, 409, 503],
  })
  async decideFunding(
    @Param() params: FundingCheckParamsDto,
    @Body() body: DecideFundingCheckDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<Onboarding>> {
    const decided = await decideFundingCheck(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      params.planId,
      params.checkId,
      body,
    );
    return idempotentResponse(decided.outcome, decided.onboarding);
  }
}

/** Staff checks of a tenant's staff (OPS-05). */
@Controller('tenants/:tenantId/staff-checks')
export class StaffChecksController {
  constructor(@Inject(API_DATABASE) private readonly api: DatabaseClients) {}

  @Get()
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The tenant's staff checks, newest first, with whether each still counts",
    status: 200,
    response: StaffCheckListSchema,
    errors: [403, 404, 503],
  })
  list(
    @Param() params: OnboardingTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<StaffCheckList> {
    return listStaffChecks(
      this.api.reader,
      onboardingCallerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post()
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('core.membership.manage', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Record a training, background check or certification of a current staff membership',
    status: 201,
    response: StaffCheckListSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async record(
    @Param() params: OnboardingTenantParamsDto,
    @Body() body: RecordStaffCheckDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<StaffCheckList>> {
    const recorded = await recordStaffCheck(
      this.api.writer,
      onboardingWriteOf(principal, authorization, idempotency, params.tenantId),
      body,
    );
    return idempotentResponse(recorded.outcome, recorded.list);
  }
}
