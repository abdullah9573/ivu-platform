import * as z from 'zod';

// Keyset pagination (database design D19; threat model API-7; Milestone 0
// task 14). A list answers at most `limit` items in a fixed order and an
// opaque `nextCursor` for the next page; offsets are never accepted, so a
// deep page costs the same as the first one. The page size is capped: a
// larger `limit` is refused with 400, not silently cut.

/** Items per page when the client sends no `limit`. */
export const DEFAULT_PAGE_SIZE = 50;
/** The largest page any list returns. */
export const MAX_PAGE_SIZE = 100;

/** An opaque page cursor (base64url, no padding). */
export const CursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

/** The paging fields of a list query; a list's own query schema extends it. */
export const PageQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: CursorSchema.optional(),
});

/** One page of `item`: the items and the cursor of the next page, or null at the end. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.strictObject({
    items: z.array(item).max(MAX_PAGE_SIZE),
    nextCursor: CursorSchema.nullable(),
  });
}
