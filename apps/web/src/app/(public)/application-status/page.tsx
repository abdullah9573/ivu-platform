import { RequireApplicant } from '@/features/auth/RequireAccess';
import { ApplicationStatusPage } from '@/features/public/ApplicationStatusPage';

/** Follow an application: applicant sign-in only. */
export default function Page() {
  return (
    <RequireApplicant>
      <ApplicationStatusPage />
    </RequireApplicant>
  );
}
