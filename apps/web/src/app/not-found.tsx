import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { PublicLayout } from '@/layouts/PublicLayout';

/** Every address the app does not have. */
export default function NotFound() {
  return (
    <PublicLayout>
      <NotFoundPage />
    </PublicLayout>
  );
}
