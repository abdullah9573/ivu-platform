import { RequireApplicant } from '@/features/auth/RequireAccess';
import { AppealPage } from '@/features/applicant/AppealPage';

/** Appeal a decision: applicant sign-in only. */
export default function Page() {
  return (
    <RequireApplicant>
      <AppealPage />
    </RequireApplicant>
  );
}
