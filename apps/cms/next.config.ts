import { withPayload } from '@payloadcms/next/withPayload';
import type { NextConfig } from 'next';

// The CMS app (Milestone 1 task 33): Payload's admin and REST API on
// Next.js, on its own host (change 12). Security headers as the web app's;
// the admin's own scripts need Payload's defaults, so no CSP is added here
// (TODO(M1-12): the edge sets the CMS host's headers with the WAF).

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  headers: async () => [
    {
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    },
  ],
};

export default withPayload(config);
