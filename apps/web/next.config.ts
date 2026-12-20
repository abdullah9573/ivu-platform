import type { NextConfig } from 'next';
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from 'next/constants';

// TODO(M1-37): replace with a nonce-based policy (script-src with 'strict-dynamic', connect-src
// limited to the API and Keycloak, img-src, font-src 'self') before the real sign-in.
const POLICY = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Next would write instructions for AI agents into AGENTS.md; this app keeps its own.
  agentRules: false,
  experimental: { agentUpgrade: false },
  headers: async () => [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: POLICY },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), geolocation=()' },
      ],
    },
  ],
};

/**
 * Mock mode answers with invented records and accepts preview accounts. A production build or server
 * therefore never has it, whatever NODE_ENV says (security review of PR 22): asking for it fails, and
 * leaving it unset switches it off.
 */
export default function nextConfig(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD || phase === PHASE_PRODUCTION_SERVER) {
    const asked = process.env.NEXT_PUBLIC_USE_MOCKS;
    if (asked !== undefined && asked !== '' && asked !== 'false') {
      throw new Error('A production build cannot use mocks. Unset NEXT_PUBLIC_USE_MOCKS.');
    }
    process.env.NEXT_PUBLIC_USE_MOCKS = 'false';
  }
  return config;
}
