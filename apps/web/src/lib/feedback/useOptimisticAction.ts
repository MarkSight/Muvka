"use client";

import { useCallback, useRef, useState } from "react";

export type OptimisticActionResult<TResult> =
  | { ok: true; result: TResult }
  | { ok: false; error: unknown };

export interface OptimisticActionConfig<TInput, TResult> {
  onOptimistic?: (input: TInput) => void;
  execute: (input: TInput) => Promise<TResult>;
  onSuccess?: (result: TResult, input: TInput) => void;
  onError?: (error: unknown, input: TInput) => void;
  rollback?: (input: TInput, error: unknown) => void;
}

export interface OptimisticActionState<TResult> {
  status: "idle" | "pending" | "success" | "error";
  result: TResult | null;
  error: unknown | null;
}

/** Internal orchestration seam used by the hook and its deterministic tests. */
export async function runOptimisticAction<TInput, TResult>(
  config: OptimisticActionConfig<TInput, TResult>,
  input: TInput,
  setState: (state: OptimisticActionState<TResult>) => void,
): Promise<OptimisticActionResult<TResult>> {
  config.onOptimistic?.(input);
  setState({ status: "pending", result: null, error: null });
  try {
    const result = await config.execute(input);
    setState({ status: "success", result, error: null });
    config.onSuccess?.(result, input);
    return { ok: true, result };
  } catch (error) {
    config.rollback?.(input, error);
    setState({ status: "error", result: null, error });
    config.onError?.(error, input);
    return { ok: false, error };
  }
}

export function useOptimisticAction<TInput, TResult>(
  config: OptimisticActionConfig<TInput, TResult>,
) {
  const [state, setState] = useState<OptimisticActionState<TResult>>({
    status: "idle",
    result: null,
    error: null,
  });
  const configRef = useRef(config);
  configRef.current = config;
  const run = useCallback(
    (input: TInput) => runOptimisticAction(configRef.current, input, setState),
    [],
  );
  const reset = useCallback(() => setState({ status: "idle", result: null, error: null }), []);
  return { run, state, reset };
}
