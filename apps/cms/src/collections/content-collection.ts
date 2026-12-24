import type { CollectionConfig, Field } from 'payload';
import { refuseUnauthorizedPublication } from '../access/publish-guard';
import { editors, publishedOrEditors, publishers } from '../access/roles';

// The shape every public content collection shares (Milestone 1 task 33;
// SRS CMS-AWARD-04): drafts and versions (editors save drafts, publishers
// publish, a rollback restores an earlier version), anonymous reads of
// published documents only, and no version history for anyone but editors
// and publishers. Text only in the pilot: uploads wait for storage on AWS
// (TODO(M1-10): media uploads with the cloud storage, coordinator decision
// 2026-12-25). English only at launch; text fields are marked localized so
// locales can be enabled later without a model change.

/** How many versions a document keeps (older ones are pruned). */
export const MAX_VERSIONS_PER_DOCUMENT = 50;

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
      delete: publishers,
    },
    versions: { drafts: true, maxPerDoc: MAX_VERSIONS_PER_DOCUMENT },
    hooks: { beforeChange: [refuseUnauthorizedPublication] },
    fields: [titleField, ...fields],
  };
}
