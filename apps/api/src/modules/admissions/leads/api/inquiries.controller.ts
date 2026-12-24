import { Body, Controller, Header, HttpCode, Inject, Post } from '@nestjs/common';
import { CreateInquiryRequestSchema } from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  BodyLimit,
  PublicRoute,
  assertPublicPathOpen,
  type DatabaseClients,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import { createInquiry } from '../application/create-inquiry.js';
import { ADMISSIONS_KEY_STORE, ADMISSIONS_PUBLIC_INQUIRIES } from './admissions-tokens.js';

// POST /v1/inquiries (Milestone 1 task 33; SRS OPS-02, FMS-04): the public
// website's admissions inquiry. No sign-in (@PublicRoute); closed unless
// PUBLIC_INQUIRIES_ENABLED opens it, which production refuses until the edge
// CAPTCHA and the per-source rate rule protect the path (TODO(M1-12)). The
// body is strict and capped; the answer is 202 with no body for a new lead
// and for a duplicate alike.

/** Body of POST /v1/inquiries. */
export class CreateInquiryDto extends createZodDto(CreateInquiryRequestSchema) {}

/** Names, an email, a phone and three codes or ids (API-4). */
const INQUIRY_BODY_LIMIT_BYTES = 2 * 1024;

/** The public inquiry route. */
@Controller('inquiries')
export class InquiriesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(ADMISSIONS_KEY_STORE) private readonly keyStore: PersonalDataKeyStore,
    @Inject(ADMISSIONS_PUBLIC_INQUIRIES) private readonly open: boolean,
  ) {}

  @Post()
  @HttpCode(202)
  @PublicRoute()
  @BodyLimit(INQUIRY_BODY_LIMIT_BYTES)
  @Header('Cache-Control', 'no-store')
  @ApiRoute({
    summary: 'Send an admissions inquiry from the public website (creates one lead with consent)',
    status: 202,
    errors: [403, 404, 409, 413, 422, 503],
  })
  async create(@Body() body: CreateInquiryDto): Promise<void> {
    assertPublicPathOpen(this.open, 'admissions.inquiries_closed');
    await createInquiry(this.api.writer, this.keyStore, body);
  }
}
