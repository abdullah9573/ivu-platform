import { BadRequestException } from '@nestjs/common';

// Keyset pagination helpers (database design D19; threat model API-7;
// Milestone 0 task 14; contract PageQuerySchema in @ivu/contracts). Lists
// are ordered by their UUIDv7 id, which is unique and grows with time, and
// the cursor is the last id of the page, base64url-encoded so clients treat
// it as opaque. A query asks for one row more than the page size: if it
// comes back, there is a next page.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The cursor of the row after which the next page starts. */
export function encodeIdCursor(id: string): string {
  if (!UUID.test(id)) throw new TypeError('a cursor id must be a lower-case UUID');
  return Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
}

/** The id a cursor names; 400 `pagination.cursor_invalid` for anything else. */
export function decodeIdCursor(cursor: string): string {
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.length !== 16 || bytes.toString('base64url') !== cursor) {
    throw new BadRequestException({ code: 'pagination.cursor_invalid' });
  }
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One page cut from `limit + 1` rows read in id order. */
export function pageOf<T extends { readonly id: string }>(
  rows: readonly T[],
  limit: number,
): { readonly items: T[]; readonly nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? encodeIdCursor(last.id) : null,
  };
}
