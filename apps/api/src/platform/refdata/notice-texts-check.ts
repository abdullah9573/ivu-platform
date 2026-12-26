import { readFile } from 'node:fs/promises';
import { NOTICE_TEXT_MAX } from '@ivu/contracts';
import { join } from 'node:path';
import { sha256Hex } from './refdata-hash.js';
import type { RawRefdataFiles } from './refdata-parse.js';

// Every published notice version's text file exists and matches the hash the
// reviewed JSON records (fix round 1, D1: "a published version always has
// its text"; click-through pass 2026-12-26: the text an applicant reads is
// pinned by the reviewed files). Run by loadRefdata after validation, so
// `refdata:apply --check` and every apply refuse a missing or changed text.

interface NoticeVersionFields {
  readonly versionNo: number;
  readonly fileId: string | null;
  readonly textSha256?: string | null;
  readonly status: string;
}

interface NoticeFields {
  readonly code: string;
  readonly versions: readonly NoticeVersionFields[];
}

/** The problems with the published notice texts of one validated file set in `dir`. */
export async function noticeTextProblems(raw: RawRefdataFiles, dir: string, label: string) {
  const privacy = raw['privacy.json'] as { notices: readonly NoticeFields[] };
  const problems: string[] = [];
  for (const notice of privacy.notices) {
    for (const v of notice.versions) {
      if (v.status !== 'published' || v.fileId === null || !v.textSha256) continue;
      const where = `${label}privacy.json: notice ${notice.code} v${v.versionNo}`;
      let text: string;
      try {
        text = await readFile(join(dir, 'files', `${v.fileId}.txt`), 'utf8');
      } catch {
        problems.push(`${where}: its text file files/${v.fileId}.txt is missing`);
        continue;
      }
      if (sha256Hex(text) !== v.textSha256)
        problems.push(`${where}: its text file does not match textSha256`);
      if (text.trim() === '' || text.length > NOTICE_TEXT_MAX)
        problems.push(`${where}: its text must be 1 to ${NOTICE_TEXT_MAX} characters`);
    }
  }
  return problems;
}
