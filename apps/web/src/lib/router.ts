'use client';

import {
  useParams as useNextParams,
  usePathname,
  useRouter,
  useSearchParams,
} from 'next/navigation';
import { useCallback } from 'react';

/** Small wrappers so screens do not depend on one routing library's shapes. */
export function useLocation() {
  return { pathname: usePathname() };
}

/** Moves to another page of the app. */
export function useNavigate() {
  const router = useRouter();
  return useCallback((to: string) => router.push(to), [router]);
}

/** The dynamic parts of the current path. */
export function useParams(): Record<string, string | undefined> {
  const raw = useNextParams();
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    out[key] = Array.isArray(value) ? value[0] : value;
  }
  return out;
}

/** The query string of the current page. */
export function useQueryParams() {
  return useSearchParams();
}
