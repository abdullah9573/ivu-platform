/**
 * Shared helpers for the HQ mock server modules. Never part of a production build.
 */
import type * as hq from '@/features/hq/model';
import type { Viewer } from '@/lib/api';
import { ApiError, FRIENDLY } from '@/lib/errors';
import { HQ_TENANT } from './hq-data';

export const delay = <T>(v: T, ms = 100) => new Promise<T>((r) => setTimeout(() => r(v), ms));
export const copy = <T>(v: T) => delay(structuredClone(v));

export const forbidden = () => new ApiError(403, FRIENDLY[403] ?? 'You cannot do this.');
export const conflict = () => new ApiError(409, FRIENDLY[409] ?? 'This changed. Try again.');
export const notFound = () => new ApiError(404, 'We could not find this.');
export const notOwn = () =>
  new ApiError(403, 'You asked for this, so another authorised person must decide it.');

/** Refuses unless the viewer holds one of the codes. */
export const allow = (viewer: Viewer, ...codes: string[]) => {
  if (!codes.some((c) => viewer.permissions.includes(c))) throw forbidden();
};

/** The preview's view of the HQ tenant: the session's tenant must be the HQ tenant (TEN-01). */
export const inHq = (viewer: Viewer) => {
  if (viewer.tenantId !== HQ_TENANT) throw notFound();
};

/** Wraps a list in a single keyset page. */
export const page = <T>(items: T[]): hq.Page<T> => ({
  items: structuredClone(items),
  nextCursor: null,
});

export const now = () => new Date().toISOString();

export const find = <T extends { id: string }>(list: T[], id: string): T => {
  const hit = list.find((x) => x.id === id);
  if (!hit) throw notFound();
  return hit;
};

/** Creates an idempotent runner backed by a per-store reply map. */
export const createOnce =
  (replies: Map<string, unknown>) =>
  async <T>(key: string, work: () => T): Promise<T> => {
    await delay(null);
    if (replies.has(key)) return structuredClone(replies.get(key) as T);
    const result = work();
    replies.set(key, structuredClone(result));
    return structuredClone(result);
  };
