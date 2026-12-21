import { RequireApplicant } from '@/features/auth/RequireAccess';
import { MyApplicationsPage } from '@/features/applicant/MyApplicationsPage';

/** The applicant's applications: applicant sign-in only. */
export default function Page() {
  return (
    <RequireApplicant>
      <MyApplicationsPage />
    </RequireApplicant>
  );
}
