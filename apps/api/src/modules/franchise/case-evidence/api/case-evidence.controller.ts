import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import {
  AgreementEvidenceParamsSchema,
  ApplicationEvidenceParamsSchema,
  FileDownloadSchema,
  FundingEvidenceParamsSchema,
  OnboardingEvidenceParamsSchema,
  TeachOutPlanEvidenceParamsSchema,
  type FileDownload,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  CurrentAuthorization,
  CurrentPrincipal,
  HQ_TENANT_OBJECT,
  RequirePermission,
  type DatabaseClients,
  type Principal,
  type RequestAuthorization,
} from '../../../../platform/index.js';
import type { ObjectStorage } from '../../../files/index.js';
import {
  downloadAgreementEvidence,
  downloadApplicationEvidence,
  downloadFundingEvidence,
  downloadOnboardingEvidence,
  downloadTeachOutPlanDocument,
  type EvidenceCaller,
} from '../application/case-evidence.js';

// Evidence downloads for the approvers of a franchise case (Milestone 1
// task 6b; owner decision 2026-12-23, milestone Decisions 53). Each route
// checks the code of the people who decide that case (OpenFGA; 404 outside
// the caller's subtree, rule "Tenant in the path"): the HQ decider of an
// application (`franchise.application.decide`, on the HQ object), the HQ
// agreement approvers (`franchise.agreement.approve`), the second person
// of a teach-out plan and of an activation (`franchise.lifecycle.activate`)
// and HQ finance for funding evidence (`franchise.funding.check`), the same
// codes their decide routes check; the files module checks the purpose's
// reviewing code again on the file's tenant. Read-only GETs: no
// Idempotency-Key; the writer pool, because the read is audited before the
// link exists (SEC-07). The link is a 60-second presigned GET, served as an
// attachment with the stored type; `no-store` keeps it out of caches.
// Every route answers 503 `files.reviewer_reads_unavailable` unless the app
// turned reviewer downloads on (development and test until task 12's
// nosniff header policy, TODO(M1-12)).

/** The storage the links are signed for (the API's file storage). */
export const FRANCHISE_FILE_STORAGE = Symbol('FRANCHISE_FILE_STORAGE');
/** Whether this process serves reviewer downloads (TODO(M1-12): nosniff first). */
export const FRANCHISE_REVIEWER_DOWNLOADS = Symbol('FRANCHISE_REVIEWER_DOWNLOADS');

/** Path of a due-diligence evidence file. */
export class ApplicationEvidenceParamsDto extends createZodDto(ApplicationEvidenceParamsSchema) {}
/** Path of an agreement version's signed document. */
export class AgreementEvidenceParamsDto extends createZodDto(AgreementEvidenceParamsSchema) {}
/** Path of a teach-out plan's document. */
export class TeachOutPlanEvidenceParamsDto extends createZodDto(TeachOutPlanEvidenceParamsSchema) {}
/** Path of a funding check's evidence. */
export class FundingEvidenceParamsDto extends createZodDto(FundingEvidenceParamsSchema) {}
/** Path of a checklist or staff-check evidence file. */
export class OnboardingEvidenceParamsDto extends createZodDto(OnboardingEvidenceParamsSchema) {}

const TENANT = { type: 'tenant', from: 'param', name: 'tenantId' } as const;
const ERRORS = [403, 404, 409, 503] as const;

/** Thrown when a route runs without the guard's results (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

function callerOf(
  principal: Principal | undefined,
  authorization: RequestAuthorization | undefined,
): EvidenceCaller {
  if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
  const access = authorization?.access;
  if (access === undefined) throw new GuardResultMissingError('no caller context');
  return { personId: principal.personId, tenantIds: access.tenantIds, grants: access.grants };
}

/** HQ approvers' downloads of the evidence of the case they decide. */
@Controller()
export class CaseEvidenceController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(FRANCHISE_FILE_STORAGE) private readonly storage: ObjectStorage,
    @Inject(FRANCHISE_REVIEWER_DOWNLOADS) private readonly enabled: boolean,
  ) {}

  @Get('franchise-applications/:applicationId/evidence-files/:fileId/download')
  @RequirePermission('franchise.application.decide', HQ_TENANT_OBJECT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A short-lived download of a due-diligence evidence file, for the decider of the application (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [...ERRORS],
  })
  application(
    @Param() params: ApplicationEvidenceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return downloadApplicationEvidence(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      applicationId: params.applicationId,
      fileId: params.fileId,
      enabled: this.enabled,
      route: '/v1/franchise-applications/:applicationId/evidence-files/:fileId/download',
    });
  }

  @Get('tenants/:tenantId/franchise-agreement/versions/:versionId/evidence-files/:fileId/download')
  @RequirePermission('franchise.agreement.approve', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A short-lived download of the signed document of a draft agreement version, for its approvers (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [...ERRORS],
  })
  agreement(
    @Param() params: AgreementEvidenceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return downloadAgreementEvidence(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      versionId: params.versionId,
      fileId: params.fileId,
      enabled: this.enabled,
      route:
        '/v1/tenants/:tenantId/franchise-agreement/versions/:versionId/evidence-files/:fileId/download',
    });
  }

  @Get('tenants/:tenantId/onboarding/teach-out-plans/:planId/evidence-files/:fileId/download')
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A short-lived download of the document of a draft teach-out plan, for its approver (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [...ERRORS],
  })
  teachOutPlan(
    @Param() params: TeachOutPlanEvidenceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return downloadTeachOutPlanDocument(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      planId: params.planId,
      fileId: params.fileId,
      enabled: this.enabled,
      route:
        '/v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/evidence-files/:fileId/download',
    });
  }

  @Get(
    'tenants/:tenantId/onboarding/teach-out-plans/:planId/funding-checks/:checkId/evidence-files/:fileId/download',
  )
  @RequirePermission('franchise.funding.check', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A short-lived download of the evidence of a submitted funding check, for HQ finance (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [...ERRORS],
  })
  funding(
    @Param() params: FundingEvidenceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return downloadFundingEvidence(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      planId: params.planId,
      checkId: params.checkId,
      fileId: params.fileId,
      enabled: this.enabled,
      route:
        '/v1/tenants/:tenantId/onboarding/teach-out-plans/:planId/funding-checks/:checkId/evidence-files/:fileId/download',
    });
  }

  @Get('tenants/:tenantId/onboarding/evidence-files/:fileId/download')
  @RequirePermission('franchise.lifecycle.activate', TENANT)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      'A short-lived download of a checklist or staff-check evidence file, for the activation approver (audited)',
    status: 200,
    response: FileDownloadSchema,
    errors: [...ERRORS],
  })
  onboarding(
    @Param() params: OnboardingEvidenceParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentAuthorization() authorization: RequestAuthorization | undefined,
  ): Promise<FileDownload> {
    return downloadOnboardingEvidence(this.api.writer, this.storage, {
      caller: callerOf(principal, authorization),
      tenantId: params.tenantId,
      fileId: params.fileId,
      enabled: this.enabled,
      route: '/v1/tenants/:tenantId/onboarding/evidence-files/:fileId/download',
    });
  }
}
