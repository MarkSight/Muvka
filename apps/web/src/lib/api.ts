/**
 * 客户端请求封装：`api`（抛错式，页面主用）与 `requestJson`（返回可辨识联合，需要读状态码时用），
 * 外加 HTTP 状态到错误类别的映射。
 *
 * 数据通道：页面与组件 → 本模块 → `fetch` → `app/api/**` 的 route；请求期间按路径登记活动状态
 * （`lib/client/activity`），供忙碌指示器读。
 * 边界：本模块不做鉴权跳转、不做登出、不重试、不加超时——只负责发请求、解析 JSON、把结果变成
 * 稳定 code。重试与 401/403 的处置由调用方决定：`client/creationHomeClient.ts` 只对 status 0
 * 自己重试，`app/p/[projectId]/delivery/page.tsx` 按 `request_failed_401/403` 换权限文案。
 * 不变量：
 *   1. 不吞错误：网络失败、非 2xx、响应体解析失败都会变成调用方看得见的结果（抛错或 `ok: false`）。
 *   2. 错误形态稳定：`api` 抛出的 `Error.message` 优先取响应体的 `error` code，没有时是
 *      `request_failed_<状态码>`；fetch 本身失败固定为 `network_unreachable`。
 *   3. requestJson 的 HTTP 204 返回 null；其他成功路径解析 JSON，不做 schema 校验——字段级校验属于服务端与调用方。
 */

import { activityKindForRequest, beginActivity } from "./client/activity";

/**
 * 默认用 JSON 编码 body；`FormData` 必须保留浏览器生成的 multipart boundary——若我们自己
 * 塞 `Content-Type: application/json`，boundary 会被冲掉，服务端就解析不了上传
 * （上传接口按 scope 区分，见 `docs/designs/2026-09-13-首页规范与owner回归.md` D-011）。
 */
function bodyHeaders(body: BodyInit | null | undefined, headers: HeadersInit | undefined) {
  if (body instanceof FormData) return { ...headers };
  return { "Content-Type": "application/json", ...headers };
}

/**
 * 发一次请求并把响应体当作 `T` 返回；任何失败都抛 `Error`。
 *
 * 方法缺省：带 `json` 时为 POST，否则 GET。请求全程登记活动状态，`finally` 里一定注销，
 * 所以提前抛错也不会让忙碌指示器卡住。
 * 失败语义：网络不可达抛 `Error("network_unreachable")`；非 2xx 抛响应体里的 `error` code，
 * 没有就是 `request_failed_<状态码>`。响应体不是 JSON 时 `res.json()` 的解析错误原样冒泡，
 * 不转成稳定 code——调用方拿到的 message 会是运行时的解析错误文本。
 * 需要区分状态码、或不想用 try/catch 时改用 `requestJson`。
 */
export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const method = rest.method ?? (json !== undefined ? "POST" : "GET");
  const activityKind = activityKindForRequest(path, method);
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(path, {
        ...rest,
        method,
        headers: bodyHeaders(rest.body, rest.headers),
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    } catch {
      // 服务端不可达或网络中断——fetch 直接 reject，没有 Response 可读。
      throw new Error("network_unreachable");
    }
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `request_failed_${res.status}`);
    return data;
  } finally {
    endActivity?.();
  }
}

// ── 带类型结果的请求 ─────────────────────────────────────────────────────────
// 保留状态码与结构化错误体，给需要区分 401、404、409、422、网络失败等的调用方用。

/**
 * 请求未成功时带回的结构化失败。
 *
 * `status` 为 0 表示没有拿到 HTTP 响应（网络失败或主动取消）；`body` 为 null 表示响应体解析不出 JSON，
 * 或者压根没有响应体——此时只能靠 `status` 判断。
 */
export type HttpFailure<E = unknown> = {
  status: number;
  body: E | null;
};

/** 成功与失败两条路径的可辨识联合。 */
export type Result<T, E = unknown> = { ok: true; data: T } | { ok: false; failure: HttpFailure<E> };

/**
 * HTTP 失败的分类。用字符串常量而不是枚举，调用方不必额外 import 一个枚举就能 switch。
 */
export type HttpErrorCategory =
  | "network_unreachable"
  | "invalid_body"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "validation_error"
  | "server_error"
  | "unknown";

/**
 * 把 HTTP 状态码映射成分类；`status` 传 0 表示 fetch 失败、没有响应。
 *
 * 只映射明确的几个码：403 落到 `unknown`，权限判定由调用方按状态码或响应体自己做，
 * 不要把它当 401 处理。
 */
export function categorizeHttpStatus(status: number): HttpErrorCategory {
  switch (status) {
    case 0:
      return "network_unreachable";
    case 401:
      return "unauthorized";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 422:
      return "validation_error";
    default:
      if (status >= 500 && status < 600) return "server_error";
      return "unknown";
  }
}

/**
 * 与 `api()` 相同，但不抛错，用 `Result` 表达成功与失败。
 *
 * - 204 → `{ ok: true, data: null }`；无内容接口的调用方使用 `T = null`
 * - 其他 2xx → `{ ok: true, data: <解析后的 JSON，按 T> }`
 * - 非 2xx → `{ ok: false, failure: { status, body: <解析后的 JSON，按 E | null> } }`
 * - fetch 失败（网络不可达）→ `{ ok: false, failure: { status: 0, body: null } }`
 * - AbortError → 主动取消，按网络失败处理，不抛错
 * - 2xx 但响应体不是 JSON → 协议层失败，`{ ok: false, failure: { status: 0, body: null } }`
 * - 非 2xx 且响应体不是 JSON → 保留 HTTP 状态，`body: null`
 *
 * `status: 0` 同时覆盖网络失败、主动取消和 2xx 解析失败三种情况，调用方分不出来；
 * 想重试的话先确认这个接口本身可重复调用（`creationHomeClient` 的 prompt 润色就是先确认了才重试）。
 * 活动状态的登记与注销与 `api()` 一致。
 */
export async function requestJson<T, E = unknown>(
  url: string,
  options?: RequestInit & { json?: unknown },
): Promise<Result<T, E>> {
  const { json, ...rest } = options ?? {};
  const method = rest.method ?? (json !== undefined ? "POST" : "GET");
  const activityKind = activityKindForRequest(url, method);
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let res: Response;
    try {
      res = await fetch(url, {
        ...rest,
        method,
        headers: bodyHeaders(rest.body, rest.headers),
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    } catch (err: unknown) {
      // AbortError 是调用方主动取消，不算错误。
      if (err instanceof DOMException && err.name === "AbortError") {
        return { ok: false, failure: { status: 0, body: null } };
      }
      // 网络不可达：fetch 在没有响应的情况下抛错。
      return { ok: false, failure: { status: 0, body: null } };
    }

    // 删除接口用 204 表达成功，按 HTTP 契约没有响应体，不能把 JSON 解析失败当作删除失败。
    if (res.status === 204) return { ok: true, data: null as T };

    // 尝试把响应体解析成 JSON。
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      // 响应体不是合法 JSON。
      if (res.ok) {
        // 2xx 却不是 JSON，属于协议层失败。
        return { ok: false, failure: { status: 0, body: null } };
      }
      // 非 2xx 且 body 解析不了，至少把 HTTP 状态带回去。
      return { ok: false, failure: { status: res.status, body: null } };
    }

    if (res.ok) {
      return { ok: true, data: body as T };
    }
    return { ok: false, failure: { status: res.status, body: body as E } };
  } finally {
    endActivity?.();
  }
}
