import type { AuthStrategy, Payload } from 'payload';
import { canEdit } from '../access/roles';
import { sameOriginRequest } from './request-origin';
import { SESSION_COOKIE, cookieName, cookieValue, readSession } from './session';

// Payload's only sign-in (Milestone 1 task 33): the CMS session cookie set
// after a Keycloak sign-in (auth/keycloak.ts, the /admin-auth routes).
// Payload's local email-and-password login is disabled on the users
// collection. A person without a CMS code, or whose session ran out, is no
// user at all; the CMS user row only mirrors the person id and the codes of
// the last sign-in, and nobody edits it in the CMS.

/** The CMS users collection's slug. */
export const USERS = 'users';

async function upsertUser(
  payload: Payload,
  personId: string,
  permissions: readonly string[],
): Promise<Record<string, unknown>> {
  const found = await payload.find({
    collection: USERS,
    where: { personId: { equals: personId } },
    limit: 1,
    overrideAccess: true,
    depth: 0,
  });
  const existing = found.docs[0] as Record<string, unknown> | undefined;
  if (existing === undefined) {
    return (await payload.create({
      collection: USERS,
      data: { personId, permissions: [...permissions] },
      overrideAccess: true,
    })) as unknown as Record<string, unknown>;
  }
  const stored = (existing.permissions as string[] | undefined) ?? [];
  if (stored.join(',') === permissions.join(',')) return existing;
  return (await payload.update({
    collection: USERS,
    id: existing.id as number | string,
    data: { permissions: [...permissions] },
    overrideAccess: true,
  })) as unknown as Record<string, unknown>;
}

/** The Keycloak session strategy, with the CMS's session key and address. */
export function keycloakSessionStrategy(settings: {
  readonly sessionSecret: string;
  readonly serverUrl: string;
}): AuthStrategy {
  const name = cookieName(SESSION_COOKIE, settings.serverUrl);
  return {
    name: 'keycloak-session',
    authenticate: async ({ headers, payload, req }) => {
      // The cookie counts only on the CMS's own requests (CSRF).
      const origins = Array.isArray(payload.config.csrf) ? payload.config.csrf : [];
      if (!sameOriginRequest(headers, req?.method, origins)) return { user: null };
      const session = await readSession(
        cookieValue(headers.get('cookie'), name),
        settings.sessionSecret,
      );
      if (session === null || !canEdit({ id: 0, permissions: session.permissions })) {
        return { user: null };
      }
      const user = await upsertUser(payload, session.personId, session.permissions);
      return { user: { collection: USERS, ...user } as never };
    },
  };
}
