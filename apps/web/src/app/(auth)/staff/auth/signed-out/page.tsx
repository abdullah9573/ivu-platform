import { SignedOutPage } from '@/features/auth/AuthCallbackPage';

/** Route /staff/auth/signed-out: the ivu-staff client's post-logout redirect URI. */
export default function Page() {
  return <SignedOutPage />;
}
