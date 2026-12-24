import * as z from 'zod';
import { approvalRef, date, id, label, positive } from './refdata-schema-parts.js';

// The course content parts of curriculum.json (Milestone 2 task 14; data
// model 2.5; LMS-COURSE-01, LMS-COURSE-06): a course version's outcomes and
// their program-outcome mappings, its units by week with activities and
// content assets, and the licenses the assets are used under. Every asset
// names a license and a classification, so an asset without either fails
// the schema. The cross references (codes, languages, variants, licenses)
// are checked in content-references.ts.

const outcomeCode = z.string().regex(/^[A-Z0-9][A-Z0-9_.-]{0,19}$/, 'outcome code');
const catalogCode = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/, 'upper-case code');
/** A license code, as the content assets name it. */
const licenseCode = z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/, 'license code');

/** A course outcome and the program outcomes it serves (LMS-COURSE-01). */
export const courseOutcomeSchema = z.strictObject({
  code: outcomeCode,
  position: z.int().min(1).max(50),
  description: label(1000),
  cognitiveLevel: z.enum(['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create']),
  /** An assessed outcome must map to at least one approved program outcome. */
  assessed: z.boolean(),
  programOutcomes: z
    .array(
      z.strictObject({
        program: z.strictObject({ code: catalogCode, version: positive }),
        code: outcomeCode,
      }),
    )
    .max(20),
});

/** One content asset of a unit (LMS-COURSE-03, -05, -06). */
export const contentAssetSchema = z.strictObject({
  id,
  kind: z.enum(['text', 'video', 'audio', 'slides', 'ebook', 'simulation']),
  /** learning (may be embedded for retrieval, D17), assessment (never to a tutor) or restricted. */
  classification: z.enum(['learning', 'assessment', 'restricted']),
  /** The license the asset is used under (required, LMS-COURSE-06). */
  license: licenseCode,
  /** A ref.json language code. */
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'language code'),
  title: label(300),
  fileId: id.nullable(),
  muxAssetId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .nullable(),
  hasCaptions: z.boolean(),
  hasTranscript: z.boolean(),
  /** The asset of the same course version this one is a language variant of. */
  variantOf: id.nullable(),
});

/** A unit of a course version, by week, with its activities and assets. */
export const unitSchema = z.strictObject({
  id,
  weekNo: z.int().min(1).max(104),
  position: z.int().min(1).max(200),
  title: label(300),
  activities: z
    .array(
      z.strictObject({
        id,
        kind: z.enum([
          'reading',
          'video',
          'discussion',
          'practice',
          'assignment',
          'quiz',
          'live_session',
        ]),
        title: label(300),
        position: z.int().min(1).max(200),
      }),
    )
    .max(200),
  assets: z.array(contentAssetSchema).max(200),
});

/** A license of content assets, approved on its own; only its expiry may change. */
export const licenseSchema = z.strictObject({
  id,
  code: licenseCode,
  holder: label(200),
  terms: label(2000),
  restriction: z.enum(['open', 'restricted']),
  expiresOn: date.nullable(),
  approval: approvalRef,
});
