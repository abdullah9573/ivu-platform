import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import {
  PublicPrivacyNoticeParamsSchema,
  PublicPrivacyNoticeSchema,
  type PublicPrivacyNotice,
} from '@ivu/contracts';
import { createZodDto } from 'nestjs-zod';
import {
  API_DATABASE,
  ApiRoute,
  PublicRoute,
  type DatabaseClients,
} from '../../../../platform/index.js';
import { readPublicNotice } from '../application/public-notice.js';

// GET /v1/public/privacy-notices/{noticeVersionId} (click-through pass
// 2026-12-26; GDPR Art. 13): the text of a published notice version, so an
// applicant reads what they accept before they accept it. Public reference
// data: no sign-in, and a published version never changes, so browsers and
// the edge may keep it for an hour; the texts are kept in memory once read.
// TODO(M1-12): the WAF rate rule for anonymous /v1/public/privacy-notices*
// callers (and a cache key without the query string) must be live before
// staging, as for the public catalog.

/** Path of the notice read. */
export class PublicPrivacyNoticeParamsDto extends createZodDto(PublicPrivacyNoticeParamsSchema) {}

/** The token of the notice text options (fixture texts in development and test only). */
export const PRIVACY_NOTICE_TEXTS = Symbol('PRIVACY_NOTICE_TEXTS');

/** The public privacy notice route. */
@Controller('public/privacy-notices')
export class PublicNoticesController {
  constructor(
    @Inject(API_DATABASE) private readonly api: DatabaseClients,
    @Inject(PRIVACY_NOTICE_TEXTS) private readonly texts: { fixtures: boolean },
  ) {}

  @Get(':noticeVersionId')
  @PublicRoute()
  @Header('Cache-Control', 'public, max-age=3600')
  @ApiRoute({
    summary: 'The text of a published privacy notice version',
    status: 200,
    response: PublicPrivacyNoticeSchema,
    errors: [404, 503],
  })
  read(@Param() params: PublicPrivacyNoticeParamsDto): Promise<PublicPrivacyNotice> {
    return readPublicNotice(this.api.reader, this.texts, params.noticeVersionId);
  }
}
