'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/** Props of Dialog. */
export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}
/**
 * Native <dialog>: focus stays inside and Escape closes it. A boxed surface is allowed here
 * (README principle 2: dialogs), radius-lg, no shadow. A written "Close" button sits beside the
 * title, because Escape alone is not discoverable.
 */
export function Dialog({ open, title, onClose, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Closing the native dialog fires its close event, which calls onClose once.
  const close = () => {
    const d = ref.current;
    if (d?.open && typeof d.close === 'function') d.close();
    else onClose();
  };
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
    <dialog ref={ref} className="ivu-dialog" aria-labelledby={titleId} onClose={onClose}>
      <div className="ivu-dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="ivu-text-btn" onClick={close}>
          Close
        </button>
      </div>
      {open ? children : null}
    </dialog>
  );
}
