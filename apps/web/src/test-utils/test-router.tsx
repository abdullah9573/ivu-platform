import { createContext, useContext, useState, type ReactNode } from 'react';

interface Route {
  /** For example `/apply/:id`. */
  pattern: string;
  element: ReactNode;
}

interface RouterState {
  path: string;
  params: Record<string, string>;
  push: (to: string) => void;
}

/** Stands in for the Next router in tests. */
export const TestRouterContext = createContext<RouterState | null>(null);

/** Reads the test router. */
export function useTestRouter(): RouterState {
  const ctx = useContext(TestRouterContext);
  if (!ctx) throw new Error('Wrap the component in <TestRouter> in this test.');
  return ctx;
}

function match(pattern: string, pathname: string): Record<string, string> | null {
  const a = pattern.split('/').filter(Boolean);
  const b = pathname.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i += 1) {
    const want = a[i] as string;
    const got = b[i] as string;
    if (want.startsWith(':')) params[want.slice(1)] = got;
    else if (want !== got) return null;
  }
  return params;
}

/** A tiny stand-in for the Next.js router, so screens can be tested without a server. */
export function TestRouter({ initial, routes }: { initial: string; routes: Route[] }) {
  const [path, setPath] = useState(initial);
  const pathname = path.split('?')[0] as string;
  const hit = routes.map((r) => ({ r, params: match(r.pattern, pathname) })).find((x) => x.params);
  const state: RouterState = { path, params: hit?.params ?? {}, push: setPath };
  return (
    <TestRouterContext.Provider value={state}>
      {hit ? hit.r.element : null}
    </TestRouterContext.Provider>
  );
}
