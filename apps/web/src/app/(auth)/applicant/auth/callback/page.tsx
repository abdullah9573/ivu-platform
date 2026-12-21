import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';

/** Route /applicant/auth/callback: the ivu-applicant client's redirect URI (docker/keycloak/realm-ivu.json). */
export default function Page() {
  return <AuthCallbackPage kind="applicant" />;
}
