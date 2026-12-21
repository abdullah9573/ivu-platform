import { Suspense } from 'react';
import { RequireApplicant } from '@/features/auth/RequireAccess';
import { RegisterPage } from '@/features/applicant/RegisterPage';

/** Finish the applicant account (task 2): applicant sign-in only. */
export default function Page() {
  return (
    <Suspense>
      <RequireApplicant>
        <RegisterPage />
      </RequireApplicant>
    </Suspense>
  );
}
