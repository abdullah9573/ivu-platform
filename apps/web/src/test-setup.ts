import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

// Screens read the route through next/navigation. Tests use <TestRouter> instead of a server.
vi.mock('next/navigation', async () => {
  const { useTestRouter } = await import('./test-utils/test-router');
  return {
    usePathname: () => useTestRouter().path.split('?')[0],
    useSearchParams: () => new URLSearchParams(useTestRouter().path.split('?')[1] ?? ''),
    useParams: () => useTestRouter().params,
    useRouter: () => {
      const { push } = useTestRouter();
      return { push, replace: push, back: () => undefined, refresh: () => undefined };
    },
  };
});

// jsdom has no media queries. Tests behave like a browser with no preference set.
window.matchMedia ??= (query: string) =>
  ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }) as unknown as MediaQueryList;
