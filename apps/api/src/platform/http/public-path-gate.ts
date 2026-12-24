import { ForbiddenException } from '@nestjs/common';

// The gate of the public paths the edge protects (Milestone 1 tasks 2 and
// 33; owner decision 2026-12-18: public registration only after the edge
// CAPTCHA and the rate limit; threat model IDN-3, IDN-9). A path a person
// reaches without signing in (self-registration, the website inquiry) stays
// closed until its setting opens it, and production refuses to open any of
// them until the WAF CAPTCHA and the per-source rate rule of task 12 protect
// it (platform/config: EDGE_GATED_FLAGS, TODO(M1-12)). The CAPTCHA itself is
// checked at the edge; this is the application's side of it.

/** Refuses a closed public path with its fixed code (403). */
export function assertPublicPathOpen(open: boolean, closedCode: string): void {
  if (!open) throw new ForbiddenException({ code: closedCode });
}
