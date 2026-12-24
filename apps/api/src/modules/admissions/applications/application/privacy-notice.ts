import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { AcceptPrivacyNoticeRequest, ApplicationPrivacyNotice } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type Database,
  type PersonalDataKeyStore,
} from '../../../../platform/index.js';
import {
  selfContext,
  type ApplicantCaller,
  type ApplicantWrite,
  type ApplicationOutcome,
} from './application-access.js';
import { currentNotice, publishedEntry } from './application-market.js';
import { ownRow } from './application-rows.js';
import { applicantWrite, assertDraftVersion } from './applicant-write.js';

interface NoticeRow extends Record<string, unknown> {
  id: string;
  title: string;
  version_no: number;
  locale: string;
  effective_from: string;
  file_id: string | null;
}

/**
 * The privacy notice for application processing in effect now for the
 * market of the application's entry: the version for the entry's country
 * first, then one for all countries; the latest in effect wins (data model
 * 2.3). The applicant may accept only this one, and must accept it again
 * before submitting once a newer one is in effect.
 */
export async function readPrivacyNotice(
  db: Database,
  caller: ApplicantCaller,
  applicationId: string,
): Promise<ApplicationPrivacyNotice> {
  const context = selfContext(caller);
  const entryId = await withTransactionContext(
    db,
    context,
    async (tx) => (await ownRow(tx, caller, applicationId)).catalog_entry_id,
  );
  const entry = await publishedEntry(db, context, entryId);
  if (entry === undefined)
    throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
  // One selection for serving, accepting and submitting: the database's
  // admissions.current_application_notice() (commit review of task 24).
  const notice = await withTransactionContext(db, context, async (tx) => {
    const result = await tx.execute<NoticeRow>(
      sql`SELECT v.id::text, n.title, v.version_no, v.locale, v.effective_from::text,
                 v.file_id::text
            FROM privacy.notice_versions v
            JOIN privacy.notices n ON n.id = v.notice_id
           WHERE v.id = admissions.current_application_notice(${entry.countryCode})`,
    );
    return result.rows[0];
  });
  // Production has no applicant notice until the owner publishes its text
  // (as for leads, task 23): no application can be sent before it exists.
  if (notice === undefined) throw new ConflictException({ code: 'admissions.notice_unavailable' });
  return {
    noticeVersionId: notice.id,
    title: notice.title,
    versionNo: Number(notice.version_no),
    locale: notice.locale,
    effectiveFrom: notice.effective_from,
    fileId: notice.file_id,
  };
}

/**
 * Records that the applicant read this notice version: only the current one
 * of the entry's market (422 `admissions.notice_not_valid` otherwise; the
 * guard checks it again).
 */
export async function acceptPrivacyNotice(
  db: Database,
  keyStore: PersonalDataKeyStore,
  write: ApplicantWrite,
  applicationId: string,
  body: AcceptPrivacyNoticeRequest,
): Promise<ApplicationOutcome> {
  return applicantWrite(
    db,
    keyStore,
    write,
    applicationId,
    'admissions.application.privacy_notice_accepted',
    async (tx, row) => {
      assertDraftVersion(row, body.rowVersion);
      // Only the current notice of the entry's market (the selection that
      // readPrivacyNotice() serves; the guard checks it again on a change).
      const market = await tx.execute<{ country_code: string }>(
        sql`SELECT e.country_code FROM admissions.published_catalog_entry(${row.catalog_entry_id}::uuid) e`,
      );
      const country = market.rows[0]?.country_code;
      if (country === undefined) {
        throw new ConflictException({ code: 'admissions.catalog_entry_not_open' });
      }
      if ((await currentNotice(tx, country)) !== body.noticeVersionId) {
        throw new UnprocessableEntityException({ code: 'admissions.notice_not_valid' });
      }
      await tx.execute(
        sql`UPDATE admissions.applications SET policy_version_id = ${body.noticeVersionId}::uuid
             WHERE id = ${applicationId}::uuid`,
      );
    },
  );
}
