'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

type Tone = 'info' | 'success' | 'danger';
interface ToastItem {
  id: number;
  tone: Tone;
  text: string;
}

const ToastCtx = createContext<((text: string, tone?: Tone) => void) | null>(null);

/**
 * Short confirmations ("Saved"). Success and info fade after six seconds. Errors stay until closed,
 * because someone may need to act on them. Never the only place a result appears.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const timers = useRef<number[]>([]);

  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);

  const dismiss = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (text: string, tone: Tone = 'success') => {
      const id = next.current++;
      setItems((l) => [...l, { id, tone, text }]);
      if (tone !== 'danger') timers.current.push(window.setTimeout(() => dismiss(id), 6000));
    },
    [dismiss],
  );
  const value = useMemo(() => show, [show]);

  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="ivu-toasts" role="region" aria-label="Notifications">
        {items.map((t) => (
          <div
            key={t.id}
            className={`ivu-toast ivu-toast-${t.tone}`}
            role={t.tone === 'danger' ? 'alert' : 'status'}
          >
            <span>{t.text}</span>
            <button
              type="button"
              className="ivu-toast-close"
              onClick={() => dismiss(t.id)}
              aria-label="Close message"
            >
              Close
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Shows a short confirmation message. */
export function useToast() {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
