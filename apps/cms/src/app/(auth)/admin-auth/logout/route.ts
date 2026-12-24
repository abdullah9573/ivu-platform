import { readCmsSettings } from '../../../../config/cms-env';
import { signOut, toResponse } from '../../../../auth/sign-in';

/** Signs out of the CMS and Keycloak (Milestone 1 task 33). */
export function GET(): Response {
  return toResponse(signOut(readCmsSettings()));
}
