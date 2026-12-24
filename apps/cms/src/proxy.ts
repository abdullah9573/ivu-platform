import { NextResponse, type NextRequest } from 'next/server';

// Payload's own login and logout pages are replaced by the Keycloak sign-in
// (Milestone 1 task 33: local login is disabled). This only redirects; it
// never decides access (architecture change 12: no authorization in the
// proxy alone): Payload's access rules and the session strategy do.

/** Sends Payload's login and logout pages to the Keycloak routes. */
export function proxy(request: NextRequest): NextResponse {
  const target = request.nextUrl.pathname.endsWith('/logout') ? 'logout' : 'login';
  return NextResponse.redirect(new URL(`/admin-auth/${target}`, request.url));
}

/** Only Payload's login and logout pages. */
export const config = { matcher: ['/admin/login', '/admin/logout'] };
