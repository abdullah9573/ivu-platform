import { NextResponse, type NextRequest } from 'next/server';
import { contentSecurityPolicy, originOf } from '@/lib/csp';

/**
 * Sets a fresh nonce and the strict Content Security Policy on every page (task 37). Next.js reads
 * the nonce from the request's policy and puts it on its own scripts. No authorization happens
 * here: the API decides every request (CONTRIBUTING.md section 4, "no authorization in middleware").
 */
export function proxy(request: NextRequest) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = btoa(String.fromCharCode(...bytes));
  const policy = contentSecurityPolicy({
    nonce,
    dev: process.env.NODE_ENV === 'development',
    apiOrigin: originOf(process.env.NEXT_PUBLIC_API_BASE_URL),
    keycloakOrigin: originOf(process.env.NEXT_PUBLIC_KEYCLOAK_ISSUER),
    uploadOrigin: originOf(process.env.NEXT_PUBLIC_FILES_UPLOAD_URL),
  });
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

/** Every page, but not the static files, which carry no script of their own. */
export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
