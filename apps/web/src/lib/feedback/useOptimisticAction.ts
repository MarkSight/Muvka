"use client";

/**
 * 乐观提交编排：先按调用方的预期改本地 UI，再跑真正的写请求，失败时回滚。
 *
 * 数据通道：调用方组件 → `run(input)` → `config.execute`（通常是一次 API mutation）→ 成功回调
 * `onSuccess`／失败回调 `rollback` 加 `onError`。
 * 边界：不持有跨组件状态、不写全局 store、不发自己的请求、不自动重试、不做并发互斥或去重——
 * 重复点击该取消前一个、禁用按钮还是允许并行，由调用方按场景决定（设计文档 D-012）。
 * 不变量：
 *   1. 回调顺序：`onOptimistic` → 状态置 pending → `execute` → 成功走 `onSuccess`；失败先 `rollback`
 *      再 `onError`，`rollback` 只在抛错时各调一次。
 *   2. `run` 不抛错：`execute` 的异常被收敛成 `{ ok: false, error }`，调用方读返回值或 `state.error`。
 *   3. 成功与失败都会把 `status` 推到终态，不会停在 pending。
 * 现状：全仓还没有页面接入这个 hook，唯一使用方是 `useOptimisticAction.test.ts`。
 * 设计来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md` D-010～D-012。
 */

import { useCallback, useRef, useState } from "react";

/** `run` 的结果：成功带回业务值，失败带回原始异常。 */
export type OptimisticActionResult<TResult> =
  | { ok: true; result: TResult }
  | { ok: false; error: unknown };

/** 一次乐观提交的编排配置；四个回调都由调用方给，用于改它自己的 UI 状态。 */
export interface OptimisticActionConfig<TInput, TResult> {
  /** 提交前先把本地 UI 改成「已经成功」的样子；抛错会中断整次编排。 */
  onOptimistic?: (input: TInput) => void;
  /** 真正的写动作（通常是 API mutation）；幂等性由它自己或调用方保证，本模块不重试。 */
  execute: (input: TInput) => Promise<TResult>;
  onSuccess?: (result: TResult, input: TInput) => void;
  /** `execute` 抛错后调用；此时 `rollback` 已经跑过。 */
  onError?: (error: unknown, input: TInput) => void;
  /** 撤回 `onOptimistic` 做的本地改动；只在失败路径调用一次。 */
  rollback?: (input: TInput, error: unknown) => void;
}

/** 编排状态；`result` 只在 success 有值，`error` 只在 error 有值，两者互斥。 */
export interface OptimisticActionState<TResult> {
  status: "idle" | "pending" | "success" | "error";
  result: TResult | null;
  error: unknown | null;
}

/**
 * 不带 React 状态的最小编排实现，供 hook 与确定性测试共用。
 *
 * 调用方负责提供 `setState`——hook 传自己的 setter，测试传一个收集状态的函数。
 * 只编排时序，不发请求、不读 store；异常一律收敛成返回值。
 */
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

/**
 * 把 {@link runOptimisticAction} 接到组件状态上。
 *
 * 返回 `run`（引用稳定，可安全放进依赖数组或传给孩子）、当前 `state` 和 `reset`（回到 idle，
 * 不触发任何回调）。回调放在 ref 里每次渲染刷新，所以 `run` 拿到的始终是最新配置。
 */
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
