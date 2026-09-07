"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useRef, useState } from "react";

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  destructive?: boolean;
  pending?: boolean;
}

/**
 * A promise-based confirmation gate for destructive (re)generation that would
 * overwrite existing good content. `confirm(message)` resolves true only after
 * the user accepts; render `dialog` once in the component tree. Callers gate
 * overwrites with `if (!(await confirm(msg))) return;` and skip it entirely for
 * first-time runs so a fresh generation never prompts.
 */
export function useConfirm() {
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const [pending, setPending] = useState<{
    options: ConfirmOptions;
    resolve: (ok: boolean) => void;
  } | null>(null);
  useEffect(
    () => () => {
      const resolve = resolver.current;
      resolver.current = null;
      resolve?.(false);
    },
    [],
  );
  const confirm = useCallback((input: string | ConfirmOptions) => {
    if (resolver.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
      setPending({ options: typeof input === "string" ? { message: input } : input, resolve });
    });
  }, []);
  const settle = (ok: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    setPending(null);
    resolve?.(ok);
  };
  const dialog = pending ? (
    <ConfirmDialog
      {...pending.options}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;
  return { confirm, dialog };
}

/** Minimal confirm overlay reused for every overwrite guard. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  destructive = false,
  pending = false,
  onCancel,
  onConfirm,
}: {
  title?: string;
  message: string;
  confirmLabel?: string;
  destructive?: boolean;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const actionLabel = confirmLabel ?? t.confirmAction;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/70"
        onClick={onCancel}
        disabled={pending}
        aria-label={t.cancel}
      />
      <div className="panel relative z-10 w-full max-w-sm space-y-4 p-4">
        <div className="space-y-2">
          {title && <h2 className="text-sm font-semibold text-white">{title}</h2>}
          <p className="whitespace-pre-wrap text-sm text-zinc-200">{message}</p>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={pending} onClick={onCancel}>
            {t.cancel}
          </button>
          <button
            type="button"
            className={destructive ? "btn bg-red-600 text-white hover:bg-red-500" : "btn"}
            disabled={pending}
            onClick={onConfirm}
          >
            {actionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
