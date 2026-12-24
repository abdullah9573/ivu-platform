import type { Access, PayloadRequest } from 'payload';

// Who may do what in the CMS (Milestone 1 task 33; SRS CMS-AWARD-04;
// owner decisions 2026-12-19 Q-17 and 2026-12-20: only HQ publishes,
// through `cms_publisher`, until OPS-10). The roles come from the IVU role
// catalog: `cms_editor` holds `cms.content.edit` (drafts), `cms_publisher`
// holds `cms.content.publish` (publish, roll back, delete). A signed-in
// staff member's codes are read from the IVU API at sign-in (auth/) and
// kept on the CMS user; nobody edits them in the CMS.

/** The CMS permission codes of the IVU role catalog. */
export const CMS_EDIT = 'cms.content.edit';
/** Publishing, rolling back and deleting public content. */
export const CMS_PUBLISH = 'cms.content.publish';

/** The CMS user as the access rules read it. */
export interface CmsUser {
  readonly id: number | string;
  readonly permissions?: readonly string[] | null;
}

function codesOf(user: unknown): readonly string[] {
  const codes = (user as CmsUser | null | undefined)?.permissions;
  return Array.isArray(codes) ? codes : [];
}

/** True for a staff member who may edit drafts (an editor or a publisher). */
export function canEdit(user: unknown): boolean {
  const codes = codesOf(user);
  return codes.includes(CMS_EDIT) || codes.includes(CMS_PUBLISH);
}

/** True for a staff member who may publish, roll back and delete. */
export function canPublish(user: unknown): boolean {
  return codesOf(user).includes(CMS_PUBLISH);
}

/** Editors and publishers. */
export const editors: Access = ({ req }) => canEdit(req.user);

/** Publishers only. */
export const publishers: Access = ({ req }) => canPublish(req.user);

/**
 * Anyone reads published content; drafts and old versions only editors and
 * publishers (the row: "drafts and versions are never readable
 * anonymously").
 */
export const publishedOrEditors: Access = ({ req }) =>
  canEdit(req.user) ? true : { _status: { equals: 'published' } };

/** The admin panel: editors and publishers only. */
export function mayUseAdmin({ req }: { req: PayloadRequest }): boolean {
  return canEdit(req.user);
}
