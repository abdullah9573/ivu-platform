import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
import { vi } from 'vitest';

// findBy* and waitFor wait up to 5 s instead of 1 s: the mock server answers after 120 to 150 ms
// per call, and a loaded CI container multiplies that. They still finish as soon as the text shows.
configure({ asyncUtilTimeout: 5_000 });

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
