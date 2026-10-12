import { requestJson } from "@/lib/api";
/**
 * 界面写操作的统一收口：发请求、把失败变成稳定码，再翻成当前语言的白话。
 *
 * 数据通道：音色 / 音效库 / 设定板确认等对话框与按钮 → `submitAction`（`requestJson`）→ `app/api/**` 路由；
 * 失败时路由返回 `{error: 码, codes?: 子码[]}`，本模块原样保留，展示由 `actionFailureText` 经
 * `diagnosticCodeText` 映射成白话。
 * 边界：不重试、不判定业务规则；未登记的码不原样展示，回退通用「操作失败」。
 * 不变量：网络不可达（status 0）与无响应体的失败也给出白话，不会出现空白错误条。
 */
import { type DiagnosticParams, knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useCallback, useState } from "react";

/** 一次写操作失败的结构化结果。 */
export interface ActionFailure {
  /** 路由返回的稳定码；没有响应体时为空串。 */
  code: string;
  /** `sound_qa_failed` 这类带多个原因的失败的子码列表。 */
  codes: string[];
  status: number;
  /** 响应体里的其余字段（如 `missingEpisodeIds`、`tracks`），供需要点名对象的展示使用。 */
  detail?: Record<string, unknown>;
}

export type ActionResult<T> = { ok: true; data: T } | { ok: false; failure: ActionFailure };

interface ErrorBody {
  error?: unknown;
  codes?: unknown;
}

function failureFrom(status: number, body: ErrorBody | null): ActionFailure {
  return {
    status,
    detail: body && typeof body === "object" ? { ...(body as Record<string, unknown>) } : {},
    code: typeof body?.error === "string" ? body.error : "",
    codes: Array.isArray(body?.codes)
      ? body.codes.filter((code): code is string => typeof code === "string")
      : [],
  };
}

/** 发一次写请求；`body` 传 `FormData` 时按 multipart 发送（不手写 Content-Type）。 */
export async function submitAction<T = unknown>(
  url: string,
  init: { method: string; json?: unknown; body?: FormData },
): Promise<ActionResult<T>> {
  const result = await requestJson<T, ErrorBody>(url, {
    method: init.method,
    ...(init.json !== undefined ? { json: init.json } : {}),
    ...(init.body ? { body: init.body } : {}),
  });
  if (result.ok) return { ok: true, data: result.data };
  return { ok: false, failure: failureFrom(result.failure.status, result.failure.body) };
}

/** 失败的白话：已登记的码给词条，其余（含网络不可达）回退通用「操作失败」。 */
export function actionFailureText(failure: ActionFailure, t: Dict, params?: DiagnosticParams) {
  return (
    (failure.code ? knownDiagnosticCodeText(failure.code, t, params) : null) ?? t.operationFailed
  );
}

/** 把任意抛出的错误（`api()` 抛的 `Error(码)`）当稳定码翻成白话。 */
export function thrownErrorText(error: unknown, t: Dict): string {
  const code = error instanceof Error ? error.message : "";
  return (code ? knownDiagnosticCodeText(code, t) : null) ?? t.operationFailed;
}

/**
 * 写操作的忙碌 / 失败状态：`run` 执行一次操作，成功返回数据，失败记下结构化失败并返回 null。
 * 同一时刻只允许一个在途操作；`clear` 清掉上一次失败。
 */
export function useServerAction() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ActionFailure | null>(null);
  const run = useCallback(async <T>(operation: () => Promise<ActionResult<T>>) => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await operation();
      if (result.ok) return { data: result.data };
      setFailure(result.failure);
      return null;
    } finally {
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => setFailure(null), []);
  return { busy, failure, run, clear };
}
