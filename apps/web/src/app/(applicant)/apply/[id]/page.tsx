import { RequireApplicant } from '@/features/auth/RequireAccess';
import { ApplyPage } from '@/features/applicant/ApplyPage';

/** Apply for a programme: applicant sign-in only. */
export default function Page() {
  return (
    <RequireApplicant>
      <ApplyPage />
    </RequireApplicant>
  );
}
