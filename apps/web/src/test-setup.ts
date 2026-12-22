import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';
import { format } from 'node:util';
import { afterEach, vi } from 'vitest';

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

// Invalid HTML nesting, such as a <div> inside a <p>, is a hydration error in the browser. React
// only logs it, so a test that renders it fails here instead of passing with a warning.
const NESTING =
  /cannot be a descendant of|cannot contain a nested|cannot be a child of|validateDOMNesting/;
let nestingErrors: string[] = [];
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  const text = format(...args);
  if (NESTING.test(text)) nestingErrors.push(text);
  consoleError(...args);
};
afterEach(() => {
  const found = nestingErrors;
  nestingErrors = [];
  if (found.length > 0) throw new Error(`Invalid HTML nesting:\n${found.join('\n')}`);
});

// jsdom has no media queries. Tests behave like a browser with no preference set.
window.matchMedia ??= (query: string) =>
  ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }) as unknown as MediaQueryList;
