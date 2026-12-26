import { NotFoundException } from '@nestjs/common';
import { NOTICE_TEXT_MAX, type PublicPrivacyNotice } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  readNoticeText,
  type Database,
  type NoticeTextOptions,
} from '../../../../platform/index.js';

interface VersionRow extends Record<string, unknown> {
  id: string;
  title: string;
  version_no: number;
  locale: string;
  effective_from: string;
  file_id: string | null;
}

// Published texts never change (their hash is pinned in the reviewed reference data and checked
// on every refdata load), and there are only a few: each is read from disk once per process.
const TEXTS = new Map<string, string>();

async function cachedText(fileId: string, options: NoticeTextOptions): Promise<string | undefined> {
  const key = `${options.fixtures ? 'f' : 'p'}:${fileId}`;
  const hit = TEXTS.get(key);
  if (hit !== undefined) return hit;
  const text = await readNoticeText(fileId, options);
  if (text !== undefined) TEXTS.set(key, text);
  return text;
}

/**
 * A published notice version with its text (GDPR Art. 13; data model 2.3).
 * Notice versions are public reference data (no tenant, no person): the
 * read-only pool reads them with no context. A retired version, an unknown
 * one, or one whose text file is missing answers 404
 * `privacy.notice_not_found`, never a partial notice; a text longer than the
 * contract allows is a server error.
 */
export async function readPublicNotice(
  reader: Database,
  texts: NoticeTextOptions,
  noticeVersionId: string,
): Promise<PublicPrivacyNotice> {
  const row = (
    await reader.execute<VersionRow>(
      sql`SELECT v.id::text, n.title, v.version_no, v.locale, v.effective_from::text,
                 v.file_id::text
            FROM privacy.notice_versions v
            JOIN privacy.notices n ON n.id = v.notice_id
           WHERE v.id = ${noticeVersionId}::uuid AND v.status = 'published'`,
    )
  ).rows[0];
  const text = row?.file_id ? await cachedText(row.file_id, texts) : undefined;
  if (row === undefined || text === undefined || text.trim() === '')
    throw new NotFoundException({ code: 'privacy.notice_not_found' });
  // A published text longer than the contract allows is a broken reference-data file: a visible
  // server error, never a 404 that reads like an unknown version.
  if (text.length > NOTICE_TEXT_MAX) throw new Error('privacy notice text is longer than allowed');
  return {
    noticeVersionId: row.id,
    title: row.title,
    versionNo: Number(row.version_no),
    locale: row.locale,
    effectiveFrom: row.effective_from,
    text,
  };
}
