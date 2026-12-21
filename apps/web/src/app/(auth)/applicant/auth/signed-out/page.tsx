import { SignedOutPage } from '@/features/auth/AuthCallbackPage';

/** Route /applicant/auth/signed-out: the ivu-applicant client's post-logout redirect URI. */
export default function Page() {
  return <SignedOutPage />;
}
