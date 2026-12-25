import { randomFillSync } from 'node:crypto';

/** Lower-case canonical UUID text (D21). */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A new UUIDv7 (RFC 9562): 48-bit Unix milliseconds, then random bits. Run
 * ids are made here, so the payload keys can name the run before its row
 * exists, and the id falls into the right monthly partition (D10).
 */
export function createUuidV7(
  nowMs: number = Date.now(),
  fillRandom: (bytes: Uint8Array) => Uint8Array = randomFillSync,
): string {
  const bytes = fillRandom(new Uint8Array(16));
  let time = nowMs;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f); // version 7
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f); // variant 10
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
