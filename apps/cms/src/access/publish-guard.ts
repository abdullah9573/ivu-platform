import {
  Forbidden,
  type CollectionBeforeChangeHook,
  type CollectionBeforeOperationHook,
  type PayloadRequest,
} from 'payload';
import { CMS_EDIT, canPublish } from './roles';

// Who changes public content, and how (Milestone 1 task 33; SRS
// CMS-AWARD-04 "unauthorized publication is refused"; owner decisions
// 2026-12-20: only HQ publishes, through `cms_publisher`, and `cms_editor`
// conflicts with `cms_publisher` (`edit_and_publish`): the person who writes
// a text is not the one who puts it live; commit and domain reviews).
// - An editor's every write is a draft save (`draft: true`): Payload then
//   writes a new draft version only and leaves the live document as it is
//   (a new document starts as a draft). Any other write by an editor is
//   refused before Payload runs it: publishing, unpublishing, an update of
//   the live row, a version restore that is not restored as a draft, or a
//   copy of a published document.
// - A publisher writes no text: they publish or unpublish what an editor
//   drafted (an update whose content equals the latest draft, or that sets
//   only `_status`), restore versions (rollback) and delete. A publisher's
//   create, or an update that changes the text, is refused.
// Writes with access overridden (the server's own) are not users'.

const WRITES = new Set(['create', 'update', 'restoreVersion']);
/** Fields Payload manages; never part of the text. */
const SYSTEM_FIELDS = new Set([
  'id',
  '_status',
  'createdAt',
  'updatedAt',
  'lastChangedBy',
  'publishedBy',
]);

function canWriteText(user: unknown): boolean {
  const codes = (user as { permissions?: unknown } | null | undefined)?.permissions;
  return Array.isArray(codes) && codes.includes(CMS_EDIT);
}

/** JSON with sorted keys, so equal content compares equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The document's latest version's text fields, or undefined. */
async function latestDraft(
  req: PayloadRequest,
  collection: string,
  id: unknown,
): Promise<Record<string, unknown> | undefined> {
  if (id === undefined || id === null) return undefined;
  const latest = await req.payload.findVersions({
    collection: collection as never,
    where: { parent: { equals: id } },
    sort: '-updatedAt',
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  return (latest.docs[0] as { version?: Record<string, unknown> } | undefined)?.version;
}

/**
 * A publisher's update: it may carry no text other than the latest draft's.
 * Publishing with `_status` alone publishes that latest draft (its text is
 * copied in), so the live text is always one an editor wrote.
 */
async function publisherUpdate(
  req: PayloadRequest,
  collection: string,
  id: unknown,
  data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const fields = Object.keys(data).filter((key) => !SYSTEM_FIELDS.has(key));
  const draft = await latestDraft(req, collection, id);
  if (fields.length === 0) {
    if (data._status !== 'published' || draft === undefined) return data;
    const text = Object.fromEntries(
      Object.entries(draft).filter(([key]) => !SYSTEM_FIELDS.has(key)),
    );
    return { ...text, _status: 'published' };
  }
  if (draft === undefined || !fields.every((key) => stable(data[key]) === stable(draft[key]))) {
    throw new Forbidden(req.t);
  }
  return data;
}

/** Refuses an editor's non-draft write and a publisher's text change. */
export const refuseUnauthorizedWrites: CollectionBeforeOperationHook = async ({
  args,
  collection,
  operation,
  req,
}) => {
  const { draft, overrideAccess, data, id } = args as {
    draft?: boolean;
    overrideAccess?: boolean;
    data?: Record<string, unknown>;
    id?: unknown;
  };
  if (!WRITES.has(operation) || overrideAccess === true) return args;
  if (canPublish(req.user)) {
    if (operation === 'create') throw new Forbidden(req.t);
    if (operation === 'update') {
      return { ...args, data: await publisherUpdate(req, collection.slug, id, data ?? {}) };
    }
    return args;
  }
  if (!canWriteText(req.user) || draft !== true || data?._status === 'published') {
    throw new Forbidden(req.t);
  }
  return args;
};

/**
 * A second wall and the record of who changed what: no write leaves a
 * document published, or changes a published one's live row, without the
 * publish code; every version keeps the person who saved it and, when it
 * went live, who published it (CMS-AWARD-04; the CMS has no audit log).
 */
export const recordAndGuardChange: CollectionBeforeChangeHook = ({ data, originalDoc, req }) => {
  const status = (data as { _status?: unknown })._status;
  const wasLive = (originalDoc as { _status?: unknown } | undefined)?._status === 'published';
  if ((status === 'published' || (wasLive && status !== 'draft')) && !canPublish(req.user)) {
    throw new Forbidden(req.t);
  }
  const personId = (req.user as { personId?: unknown } | null | undefined)?.personId;
  if (typeof personId !== 'string') return data;
  return {
    ...data,
    lastChangedBy: personId,
    ...(status === 'published' ? { publishedBy: personId } : {}),
  };
};
