import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';

/** Route /staff/auth/callback: the ivu-staff client's redirect URI (docker/keycloak/realm-ivu.json). */
export default function Page() {
  return <AuthCallbackPage kind="staff" />;
}
