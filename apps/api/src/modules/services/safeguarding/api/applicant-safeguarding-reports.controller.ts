import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import { SafeguardingReportReceiptSchema, type SafeguardingReportReceipt } from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  CurrentIdempotencyRequest,
  CurrentPrincipal,
  Idempotent,
  SelfPermission,
  idempotentResponse,
  type AlertSink,
  type DatabaseClients,
  type IdempotencyRequest,
  type IdempotentResponse,
  type PersonalDataKeyStore,
  type Principal,
} from '../../../../platform/index.js';
import {
  readOwnReportAsApplicant,
  reportConcernAsApplicant,
} from '../application/applicant-reports.js';
import { CreateSafeguardingReportDto } from './safeguarding-reports.controller.js';
import { idempotencyOf } from './safeguarding-caller.js';
import {
  SERVICES_ALERT_SINK,
  SERVICES_APPLICANT_CLIENT_IDS,
  SERVICES_KEY_STORE,
} from './safeguarding-tokens.js';

// The self safeguarding report routes of applicants (Milestone 1 task 45;
// owner decision 2026-12-24) and students (Milestone 2 task 2; the catalog's
// `student` role holds `safeguarding.report.create`); SRS OPS-09, REG-04. A
// self rule, for a person signed in through the applicant client, which
// students use too (Decisions 13). The database decides the tenant: a
// student's current franchise, otherwise the handling franchise of the
// applicant's latest live or recently closed application; the path and body
// never name a tenant. The reporter sees only the status of their own
// report, and the case goes only to the designated HQ officer.

/** Path of the applicant's own report. */
export class ApplicantReportParamsDto extends createZodDto(
  z.strictObject({ reportId: z.uuid() }),
) {}

/** A report: up to 4000 characters of text (up to 16 KiB of UTF-8) and two codes. */
const REPORT_BODY_LIMIT_BYTES = 20 * 1024;

/** Thrown when a route runs without what the guards must have set (a wiring bug, 500). */
class GuardResultMissingError extends Error {
  override readonly name = 'GuardResultMissingError';
}

/** The applicant's routes. */
@Controller('me/safeguarding-reports')
export class ApplicantSafeguardingReportsController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(SERVICES_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(SERVICES_ALERT_SINK) private readonly alert: AlertSink,
    @Inject(SERVICES_APPLICANT_CLIENT_IDS) private readonly applicantClients: readonly string[],
  ) {}

  private applicant(principal: Principal | undefined): string {
    if (principal?.kind !== 'person') throw new GuardResultMissingError('no person principal');
    // Applicants sign in through the applicant client (Decisions 13).
    if (!this.applicantClients.includes(principal.clientId)) {
      throw new ForbiddenException({ code: 'services.applicant_client_required' });
    }
    return principal.personId;
  }

  @Post()
  @Idempotent()
  @BodyLimit(REPORT_BODY_LIMIT_BYTES)
  @SelfPermission('safeguarding.self.report')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary:
      "Report a safeguarding concern as a student or applicant; it goes to the student's franchise or the application's, and at once to the designated HQ officer",
    status: 201,
    response: SafeguardingReportReceiptSchema,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async report(
    @Body() body: CreateSafeguardingReportDto,
    @CurrentPrincipal() principal: Principal | undefined,
    @CurrentIdempotencyRequest() idempotency: IdempotencyRequest | undefined,
  ): Promise<IdempotentResponse<SafeguardingReportReceipt>> {
    const reported = await reportConcernAsApplicant(
      this.api.writer,
      this.keyStore,
      this.alert,
      { personId: this.applicant(principal), idempotency: idempotencyOf(idempotency) },
      {
        priority: body.priority,
        description: body.description,
        ...(body.subjectPersonId === undefined ? {} : { subjectPersonId: body.subjectPersonId }),
      },
    );
    return idempotentResponse(reported.outcome, reported.body);
  }

  @Get(':reportId')
  @SelfPermission('safeguarding.self.report')
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: "The student's or applicant's own safeguarding report: its status only",
    status: 200,
    response: SafeguardingReportReceiptSchema,
    errors: [403, 404, 503],
  })
  async read(
    @Param() params: ApplicantReportParamsDto,
    @CurrentPrincipal() principal: Principal | undefined,
  ): Promise<SafeguardingReportReceipt> {
    return readOwnReportAsApplicant(
      this.api.writer,
      this.keyStore,
      this.applicant(principal),
      params.reportId,
    );
  }
}
