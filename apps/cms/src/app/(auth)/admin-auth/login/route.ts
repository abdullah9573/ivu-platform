import { readCmsSettings } from '../../../../config/cms-env';
import { startSignIn, toResponse } from '../../../../auth/sign-in';

/** Starts a Keycloak staff sign-in (Milestone 1 task 33). */
export async function GET(): Promise<Response> {
  return toResponse(await startSignIn(readCmsSettings()));
}

/** Never built once and cached: each sign-in has its own state (security review). */
export const dynamic = 'force-dynamic';
