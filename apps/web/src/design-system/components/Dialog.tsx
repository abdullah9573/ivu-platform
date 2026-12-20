'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/** Props of Dialog. */
export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}
/** Native <dialog>: focus stays inside and Escape closes it. Boxed surface is allowed here (README: dialogs). */
export function Dialog({ open, title, onClose, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === 'function') d.showModal();
      else d.setAttribute('open', '');
    }
    if (!open && d.open) {
      if (typeof d.close === 'function') d.close();
      else d.removeAttribute('open');
    }
  }, [open]);
  return (
    <dialog ref={ref} className="ds-dialog" aria-labelledby="ds-dialog-title" onClose={onClose}>
      <h2 id="ds-dialog-title">{title}</h2>
      {open ? children : null}
    </dialog>
  );
}
