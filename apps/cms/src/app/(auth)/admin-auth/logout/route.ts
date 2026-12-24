import { readCmsSettings } from '../../../../config/cms-env';
import { signOut, toResponse } from '../../../../auth/sign-in';

/** Signs out of the CMS and Keycloak (Milestone 1 task 33). */
export function GET(): Response {
  return toResponse(signOut(readCmsSettings()));
}

/** Never built once and cached: each sign-in has its own state (security review). */
export const dynamic = 'force-dynamic';
