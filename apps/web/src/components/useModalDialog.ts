"use client";

import { useEffect, useRef } from "react";

/**
 * Native modal owns focus trapping, Escape and focus restoration.
 * The onClose callback bridges the native dialog.close() event (Escape key,
 * click-outside via backdrop) back to the React parent state.
 */
export function useModalDialog(open: boolean, onClose?: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    const handleClose = () => onClose?.();
    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("close", handleClose);
      if (dialog.open) dialog.close();
    };
  }, [open, onClose]);
  return ref;
}
