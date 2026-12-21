import { Suspense } from 'react';
import { LoginPage } from '@/features/auth/LoginPage';

/** Route /login. */
export default function Page() {
  return (
    <Suspense>
      <LoginPage />
    </Suspense>
  );
}
