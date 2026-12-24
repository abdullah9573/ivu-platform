import { readCmsSettings } from '../../../../config/cms-env';
import { finishSignIn, toResponse } from '../../../../auth/sign-in';

/** Finishes a Keycloak staff sign-in into a CMS session (Milestone 1 task 33). */
export async function GET(request: Request): Promise<Response> {
  const result = await finishSignIn(
    readCmsSettings(),
    new URL(request.url).searchParams,
    request.headers.get('cookie'),
  );
  return toResponse(result);
}

/** Never built once and cached: each sign-in has its own state (security review). */
export const dynamic = 'force-dynamic';
