import type { CollectionConfig } from 'payload';
import { mayUseAdmin } from '../access/roles';
import { USERS, keycloakSessionStrategy } from '../auth/strategy';

// The CMS's users (Milestone 1 task 33): HQ staff who signed in through
// Keycloak and hold `cms_editor` or `cms_publisher` in the IVU role
// catalog. Local login is disabled (no passwords, no email login, no
// password reset): offboarding the Keycloak account ends CMS access. Rows
// are written only by the sign-in strategy; nobody creates, edits or
// deletes them through the CMS, and a person sees only their own row. No
// personal data beyond the person id.

/** The users collection, signing in with the CMS session. */
export function usersCollection(settings: {
  readonly sessionSecret: string;
  readonly serverUrl: string;
}): CollectionConfig {
  return {
    slug: USERS,
    admin: { useAsTitle: 'personId', hidden: true },
    auth: {
      disableLocalStrategy: true,
      strategies: [keycloakSessionStrategy(settings)],
    },
    access: {
      admin: mayUseAdmin,
      read: ({ req }) => (req.user ? { id: { equals: req.user.id } } : false),
      create: () => false,
      update: () => false,
      delete: () => false,
      unlock: () => false,
    },
    fields: [
      { name: 'personId', type: 'text', required: true, unique: true, index: true },
      {
        name: 'permissions',
        type: 'select',
        hasMany: true,
        options: ['cms.content.edit', 'cms.content.publish'],
      },
    ],
  };
}
