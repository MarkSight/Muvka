"use client";

import { useEffect, useRef } from "react";

/**
 * Native modal owns focus trapping, Escape and focus restoration.
 * The hook is the SINGLE owner of showModal/close: React never renders the
 * `open` attribute (that race was exactly how dialogs silently stayed
 * non-modal — UI-01), and the close callback is bridged from the native
 * dialog `close` event (Escape, click-outside via backdrop) back to the
 * parent. The callback lives in a ref so an unstable `onClose` identity or an
 * async data refresh re-rendering the parent can never re-run the
 * open/close effect and reset input focus mid-editing.
 */
export function useModalDialog(open: boolean, onClose?: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    const handleClose = () => onCloseRef.current?.();
    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("close", handleClose);
      if (dialog.open) dialog.close();
    };
  }, [open]);
  return ref;
}
