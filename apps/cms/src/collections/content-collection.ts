import type { CollectionConfig, Field } from 'payload';
import { recordAndGuardChange, refuseUnauthorizedWrites } from '../access/publish-guard';
import { canEdit, editors, publishedOrEditors, publishers } from '../access/roles';

// The shape every public content collection shares (Milestone 1 task 33;
// SRS CMS-AWARD-04): drafts and versions (editors only save drafts,
// publishers publish, unpublish and roll back by restoring a version), anonymous reads of
// published documents only, and no version history for anyone but editors
// and publishers. Text only in the pilot: uploads wait for storage on AWS
// (TODO(M1-10): media uploads with the cloud storage, coordinator decision
// 2026-12-25). English only at launch; text fields are marked localized so
// locales can be enabled later without a model change.

/** How many versions a document keeps (older ones are pruned); 0 keeps all. */
export const MAX_VERSIONS_PER_DOCUMENT = 50;

/** Who saved a version and who published it: person ids, set by the server. */
// Staff person ids: CMS staff read them, never the public; nobody writes
// them (the beforeChange hook sets them; commit review).
const provenanceAccess = {
  read: ({ req }: { req: { user?: unknown } }) => canEdit(req.user),
  create: () => false,
  update: () => false,
};
const provenanceFields: Field[] = [
  {
    name: 'lastChangedBy',
    type: 'text',
    access: provenanceAccess,
    admin: { readOnly: true, position: 'sidebar' },
  },
  {
    name: 'publishedBy',
    type: 'text',
    access: provenanceAccess,
    admin: { readOnly: true, position: 'sidebar' },
  },
];

/** A slug for a public address: lower-case words joined by hyphens. */
export const slugField: Field = {
  name: 'slug',
  type: 'text',
  required: true,
  unique: true,
  index: true,
  maxLength: 120,
  validate: (value: unknown) =>
    typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
      ? true
      : 'Use lower-case letters, digits and hyphens only.',
};

/** A title, localized-ready. */
export const titleField: Field = {
  name: 'title',
  type: 'text',
  required: true,
  maxLength: 200,
  localized: true,
};

/** Builds one public content collection with the shared rules. */
export function contentCollection(
  slug: string,
  labels: { readonly singular: string; readonly plural: string },
  fields: readonly Field[],
  keepVersions: number = MAX_VERSIONS_PER_DOCUMENT,
  deletable: boolean = true,
): CollectionConfig {
  return {
    slug,
    labels,
    admin: { useAsTitle: 'title', defaultColumns: ['title', '_status', 'updatedAt'] },
    access: {
      read: publishedOrEditors,
      readVersions: editors,
      create: editors,
      update: editors,
      // A delete takes every version with it, so a collection whose history
      // must stay is never deleted, only unpublished.
      delete: deletable ? publishers : () => false,
    },
    versions: { drafts: true, maxPerDoc: keepVersions },
    hooks: {
      beforeOperation: [refuseUnauthorizedWrites],
      beforeChange: [recordAndGuardChange],
    },
    fields: [titleField, ...fields, ...provenanceFields],
  };
}
