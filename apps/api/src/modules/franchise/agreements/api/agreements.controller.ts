import { Body, Controller, Delete, Get, Header, Inject, Param, Patch, Post } from '@nestjs/common';
import {
  AgreementTenantParamsSchema,
  AgreementVersionParamsSchema,
  AgreementVersionSchema,
  ApproveAgreementVersionRequestSchema,
  CreateAgreementVersionRequestSchema,
  FranchiseAgreementSchema,
  GrantTerritoryRightRequestSchema,
  RecordSignedEvidenceRequestSchema,
  TerritoryRightParamsSchema,
  UpdateAgreementVersionRequestSchema,
  WithdrawAgreementVersionRequestSchema,
  type AgreementVersion,
  type FranchiseAgreement,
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
import type { AgreementCaller, AgreementWrite } from '../application/agreement-access.js';
import { createAgreementVersion, updateAgreementVersion } from '../application/agreement-drafts.js';
import {
  approveAgreementVersion,
  recordSignedEvidence,
  withdrawAgreementVersion,
} from '../application/agreement-signing.js';
import { readAgreementVersion, readFranchiseAgreement } from '../application/agreement-views.js';
import { grantTerritoryRight, removeTerritoryRight } from '../application/territory-rights.js';
import type { ESignatureProvider } from '../domain/e-signature.js';

// A franchise's agreement (Milestone 1 task 20; FMS-02, FMS-03, FMS-06;
// milestone Q-19). Every route checks `franchise.agreement.approve`
// (franchise_director, HQ, inherits down) on the franchise tenant in the
// path (404 outside the caller's subtree, rule "Tenant in the path"). The
// database keeps writes to callers whose scope holds HQ, refuses changes to
// a signed or approved version and exclusive territory overlaps, and signs
// a version only with signed evidence and two different approvers.
// Recording evidence and approving need a fresh second-factor sign-in.
// State-changing routes need an Idempotency-Key.

/** The provider of signed evidence (createESignatureProvider()). */
export const E_SIGNATURE_PROVIDER = Symbol('E_SIGNATURE_PROVIDER');

/** Path of the agreement routes. */
export class AgreementTenantParamsDto extends createZodDto(AgreementTenantParamsSchema) {}
/** Path of one version. */
export class AgreementVersionParamsDto extends createZodDto(AgreementVersionParamsSchema) {}
/** Path of one territory right. */
export class TerritoryRightParamsDto extends createZodDto(TerritoryRightParamsSchema) {}
/** Body of POST .../versions. */
export class CreateAgreementVersionDto extends createZodDto(CreateAgreementVersionRequestSchema) {}
/** Body of PATCH .../versions/{versionId}. */
export class UpdateAgreementVersionDto extends createZodDto(UpdateAgreementVersionRequestSchema) {}
/** Body of POST .../territory-rights. */
export class GrantTerritoryRightDto extends createZodDto(GrantTerritoryRightRequestSchema) {}
/** Body of POST .../signed-evidence. */
export class RecordSignedEvidenceDto extends createZodDto(RecordSignedEvidenceRequestSchema) {}
/** Body of POST .../approve. */
export class ApproveAgreementVersionDto extends createZodDto(
  ApproveAgreementVersionRequestSchema,
) {}

/** Body of POST .../withdraw. */
export class WithdrawAgreementVersionDto extends createZodDto(
  WithdrawAgreementVersionRequestSchema,
) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const SMALL_BODY_BYTES = 1024;
/** Up to 100 programs and 5 services (API-4). */
const TERMS_BODY_BYTES = 12 * 1024;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): AgreementCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds };
}

function writeOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
  idempotency: IdempotencyRequest | undefined,
  tenantId: string,
): AgreementWrite {
  if (idempotency === undefined) throw new GuardResultMissingError('no idempotency request');
  return { caller: callerOf(principal, authorization), tenantId, idempotency };
}

/** HQ's routes on a franchise's agreement. */
@Controller('tenants/:tenantId/franchise-agreement')
export class AgreementsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(E_SIGNATURE_PROVIDER) private readonly signatures: ESignatureProvider,
  ) {}

  @Get()
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The franchise's agreement and its versions, newest first",
    status: 200,
    response: FranchiseAgreementSchema,
    errors: [403, 404, 503],
  })
  read(
    @Param() params: AgreementTenantParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FranchiseAgreement> {
    return readFranchiseAgreement(
      this.api.reader,
      callerOf(principal, authorization),
      params.tenantId,
    );
  }

  @Post('versions')
  @Idempotent()
  @BodyLimit(TERMS_BODY_BYTES)
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Start a draft version (the agreement is created with the first one): type, term, programs and services',
    status: 201,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async create(
    @Param() params: AgreementTenantParamsDto,
    @Body() body: CreateAgreementVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const created = await createAgreementVersion(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      body,
    );
    return idempotentResponse(created.outcome, created.version);
  }

  @Get('versions/:versionId')
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'One version with its programs, services, territory rights, evidence and approvals',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 503],
  })
  readVersion(
    @Param() params: AgreementVersionParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<AgreementVersion> {
    return readAgreementVersion(
      this.api.reader,
      callerOf(principal, authorization),
      params.tenantId,
      params.versionId,
    );
  }

  @Patch('versions/:versionId')
  @Idempotent()
  @BodyLimit(TERMS_BODY_BYTES)
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Change a draft before its signed evidence and approvals (lists are replaced)',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async update(
    @Param() params: AgreementVersionParamsDto,
    @Body() body: UpdateAgreementVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const updated = await updateAgreementVersion(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      body,
    );
    return idempotentResponse(updated.outcome, updated.version);
  }

  @Post('versions/:versionId/territory-rights')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Grant a territory right on a draft; an exclusive overlap with another franchise's right is refused",
    status: 201,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async grantRight(
    @Param() params: AgreementVersionParamsDto,
    @Body() body: GrantTerritoryRightDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const granted = await grantTerritoryRight(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      body,
    );
    return idempotentResponse(granted.outcome, granted.version);
  }

  @Delete('versions/:versionId/territory-rights/:rightId')
  @Idempotent()
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Remove a territory right from a draft no one has approved',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 503],
  })
  async removeRight(
    @Param() params: TerritoryRightParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const removed = await removeTerritoryRight(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      params.rightId,
    );
    return idempotentResponse(removed.outcome, removed.version);
  }

  @Post('versions/:versionId/signed-evidence')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Record the signed agreement (a checked upload of purpose franchise.agreement) before any approval',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async recordEvidence(
    @Param() params: AgreementVersionParamsDto,
    @Body() body: RecordSignedEvidenceDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const recorded = await recordSignedEvidence(
      this.api.writer,
      this.signatures,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      body,
    );
    return idempotentResponse(recorded.outcome, recorded.version);
  }

  @Post('versions/:versionId/approve')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequireStepUp()
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Approve a complete draft with signed evidence; the second approval by another person signs it',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 422, 503],
  })
  async approve(
    @Param() params: AgreementVersionParamsDto,
    @Body() body: ApproveAgreementVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const approved = await approveAgreementVersion(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      body,
    );
    return idempotentResponse(approved.outcome, approved.version);
  }

  @Post('versions/:versionId/withdraw')
  @Idempotent()
  @BodyLimit(SMALL_BODY_BYTES)
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'Withdraw a draft that will not be signed; its territory rights stop reserving their areas',
    status: 200,
    response: AgreementVersionSchema,
    errors: [403, 404, 409, 503],
  })
  async withdraw(
    @Param() params: AgreementVersionParamsDto,
    @Body() body: WithdrawAgreementVersionDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<AgreementVersion>> {
    const withdrawn = await withdrawAgreementVersion(
      this.api.writer,
      writeOf(principal, authorization, idempotency, params.tenantId),
      params.versionId,
      body,
    );
    return idempotentResponse(withdrawn.outcome, withdrawn.version);
  }
}
