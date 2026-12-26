import * as z from 'zod';

// The published privacy notice text (click-through pass 2026-12-26; GDPR
// Art. 13 transparency; data model 2.3 `privacy.notice_versions`): an
// applicant reads the version they accept, before they accept it. Notice
// versions are public reference data and never change once published, so
// the text is served without sign-in.
//
// - GET /v1/public/privacy-notices/{noticeVersionId}

/** The most characters of notice text served. */
export const NOTICE_TEXT_MAX = 65_536;

/** Path of GET /v1/public/privacy-notices/{noticeVersionId}. */
export const PublicPrivacyNoticeParamsSchema = z.strictObject({ noticeVersionId: z.uuid() });

/** One published notice version with its text. */
export const PublicPrivacyNoticeSchema = z.strictObject({
  noticeVersionId: z.uuid(),
  title: z.string().max(200),
  versionNo: z.int().min(1),
  locale: z.string().max(35),
  effectiveFrom: z.iso.date(),
  /** Plain text, as approved in the reference data; paragraphs are separated by blank lines. */
  text: z.string().min(1).max(NOTICE_TEXT_MAX),
});

/** Path of the notice read. */
export type PublicPrivacyNoticeParams = z.infer<typeof PublicPrivacyNoticeParamsSchema>;
/** A published notice version with its text. */
export type PublicPrivacyNotice = z.infer<typeof PublicPrivacyNoticeSchema>;
