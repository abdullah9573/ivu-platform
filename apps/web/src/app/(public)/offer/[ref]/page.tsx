import { RequireApplicant } from '@/features/auth/RequireAccess';
import { OfferPage } from '@/features/public/OfferPage';

/** Answer an offer: applicant sign-in only. */
export default function Page() {
  return (
    <RequireApplicant>
      <OfferPage />
    </RequireApplicant>
  );
}
