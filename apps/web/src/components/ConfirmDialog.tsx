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

/** The callable half of `useConfirm`, kept as an overload pair so a bare
 * message still infers as text while an options object keeps its shape. */
export interface ConfirmFn {
  (message: string): Promise<boolean>;
  (options: ConfirmOptions): Promise<boolean>;
}

/**
 * A promise-based confirmation gate for destructive (re)generation that would
 * overwrite existing good content. `confirm(message)` resolves true only after
 * the user accepts; render `dialog` once in the component tree. Callers gate
 * overwrites with `if (!(await confirm(msg))) return;` and skip it entirely for
 * first-time runs so a fresh generation never prompts. Pass a `ConfirmOptions`
 * object instead of a bare string when the prompt needs a title, a label, or
 * the destructive treatment.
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
  }, []) as ConfirmFn;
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
    <div className="fixed inset-0 z-modal flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-modal)]"
        onClick={onCancel}
        disabled={pending}
        aria-label={t.cancel}
      />
      <div
        className="relative z-10 w-full space-y-5 rounded-xl border border-line bg-raised p-5 shadow-modal"
        style={{ maxWidth: "min(400px, calc(100vw - 32px))" }}
      >
        <div className="space-y-3">
          {title && <h2 className="text-18 font-medium text-fg-heading">{title}</h2>}
          <p className="whitespace-pre-wrap text-14 text-fg-muted">{message}</p>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-outline" disabled={pending} onClick={onCancel}>
            {t.cancel}
          </button>
          <button
            type="button"
            className={destructive ? "btn btn-danger" : "btn"}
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
