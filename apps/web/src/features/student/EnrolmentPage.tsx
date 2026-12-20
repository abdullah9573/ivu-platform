'use client';

import { ResourcePage } from '@/features/portals/ResourcePage';
import { PAGES } from '@/features/portals/resources';

/** Add or drop courses. */
export function EnrolmentPage() {
  return <StudentList path="/app/enrolment" />;
}

/** A list screen of the student portal. The specs hold functions, so this stays on the client. */
export function StudentList({ path }: { path: string }) {
  const spec = PAGES[path];
  if (!spec) return null;
  return <ResourcePage spec={spec} />;
}
