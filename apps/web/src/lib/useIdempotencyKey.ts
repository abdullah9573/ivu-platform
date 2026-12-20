import { useCallback, useRef } from 'react';

/**
 * The key of one write (CMS-FIN-02). A retry of the same content reuses it; changed content gets a
 * new one, so the server never mistakes an edited request for a replay.
 */
export function useIdempotencyKey() {
  const saved = useRef<{ content: string; key: string } | null>(null);
  return useCallback((content: unknown): string => {
    const text = JSON.stringify(content);
    if (saved.current?.content !== text)
      saved.current = { content: text, key: crypto.randomUUID() };
    return saved.current.key;
  }, []);
}

/**
 * A key that survives a reload, saved with the content it belongs to. It lasts as long as the store:
 * this tab by default, or the device with `localStorage`.
 */
export function storedIdempotencyKey(
  name: string,
  content: unknown,
  store: Storage = window.sessionStorage,
): string {
  const text = JSON.stringify(content);
  try {
    const s = JSON.parse(store.getItem(name) ?? '') as Record<string, string>;
    if (s.content === text && s.key) return s.key;
  } catch {
    /* none yet */
  }
  const key = crypto.randomUUID();
  store.setItem(name, JSON.stringify({ content: text, key }));
  return key;
}
