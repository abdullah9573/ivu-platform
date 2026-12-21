import { Suspense } from 'react';
import { PaymentReturnPage } from '@/features/student/PaymentReturnPage';

/** Route /app/fees/return: where the hosted checkout sends the student back. */
export default function Page() {
  return (
    <Suspense>
      <PaymentReturnPage />
    </Suspense>
  );
}
