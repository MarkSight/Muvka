/**
 * 试生成用的供应商交换记录器：包装注入给适配器的 fetch，把每次请求 / 响应记成脱敏摘要。
 *
 * 数据流：适配器经 `recorder.fetch` 发请求 → 记录器原样转发并返回原响应（响应体只读 `clone()`，
 * 调用方照常消费）→ 试生成 worker 结束时取 `snapshot()` 落进 `provider_trials.exchanges`。
 * 脱敏全部走 `sanitizeProviderExchange`：字段名与秘密值双重处理，内联媒体折叠。
 * 上限：只保留最早 5 条与最近 5 条，中间的计入 `omitted`；单条序列化 ≤ 8 KiB，整体 ≤ 64 KiB；
 * 响应体只在文本 / JSON 且 ≤ 256 KiB 时读取。全程不写日志，不持久化，进程退出即丢。
 */
import { sanitizeProviderExchange } from "./audit/auditOwner";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** 展示用的一次交换；`error` 与 `response` 互斥。 */
export interface RedactedExchange {
  seq: number;
  phase: string;
  method: string;
  url: string;
  durationMs: number;
  status?: number;
  request?: { headers?: unknown; body?: unknown };
  response?: { headers?: unknown; body?: unknown };
  error?: unknown;
}

export interface ExchangeRecorder {
  /** 交给适配器的 fetch，行为与被包装的 fetch 一致。 */
  fetch: FetchLike;
  /** 等所有进行中的记录收尾后返回快照；可重复调用。 */
  snapshot(): Promise<{ exchanges: RedactedExchange[]; omitted: number }>;
}

/** 头部与尾部各保留的条数。 */
const KEEP_EDGE = 5;
/** 响应体读取上限，单位 bytes；超过只记「已截断」。 */
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
/** 单条交换序列化上限，单位 bytes。 */
const MAX_ENTRY_BYTES = 8 * 1024;
/** 全部交换序列化上限，单位 bytes。 */
const MAX_TOTAL_BYTES = 64 * 1024;

function headersToObject(headers: Headers | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  headers?.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

/** 请求体摘要：文本 / JSON 保留内容（交给脱敏），二进制只记大小与类型。 */
function describeRequestBody(body: BodyInit | null | undefined, contentType: string): unknown {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return parseJsonOrText(body);
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return { bytes: body.byteLength, contentType };
  if (ArrayBuffer.isView(body)) return { bytes: body.byteLength, contentType };
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { bytes: body.size, contentType: contentType || body.type };
  }
  return { bytes: null, contentType: contentType || "unknown" };
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isReadableText(contentType: string): boolean {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/event-stream") return false;
  return type === "application/json" || type.endsWith("+json") || type.startsWith("text/");
}

/** 读响应体的克隆；超过上限即取消并报告截断，不把大响应读进内存。 */
async function readResponseBody(response: Response, contentType: string): Promise<unknown> {
  const lengthHeader = response.headers.get("content-length");
  const declared = lengthHeader === null ? Number.NaN : Number(lengthHeader);
  if (!isReadableText(contentType)) {
    return {
      bytes: Number.isFinite(declared) && declared >= 0 ? declared : null,
      contentType: contentType || "unknown",
    };
  }
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BODY_BYTES) {
    return { truncated: true, bytes: declared, contentType };
  }
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BODY_BYTES) {
      // 不能 await：tee 分支的 cancel 要等另一支也取消才结算，调用方还没读完原响应
      void reader.cancel().catch(() => {});
      return { truncated: true, bytes: null, contentType };
    }
    chunks.push(value);
  }
  return parseJsonOrText(Buffer.concat(chunks).toString("utf8"));
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** 单条超过 8 KiB 时先收起请求 / 响应体，再收起头，最后只留骨架。 */
function fitEntry(entry: RedactedExchange): RedactedExchange {
  if (byteSize(entry) <= MAX_ENTRY_BYTES) return entry;
  const collapse = (part: { headers?: unknown; body?: unknown } | undefined) =>
    part?.body === undefined
      ? part
      : { ...part, body: { truncated: true, bytes: byteSize(part.body) } };
  const withoutBodies: RedactedExchange = {
    ...entry,
    ...(entry.request ? { request: collapse(entry.request) } : {}),
    ...(entry.response ? { response: collapse(entry.response) } : {}),
  };
  if (byteSize(withoutBodies) <= MAX_ENTRY_BYTES) return withoutBodies;
  const { request: _request, response: _response, ...skeleton } = withoutBodies;
  return { ...skeleton, error: skeleton.error ?? { truncated: true } };
}

/**
 * 创建记录器。`secrets` 是该连接已解密的凭证值，会从所有记录的文本与 URL 里抹掉。
 * `phase` 默认按方法区分：写请求算 `submit`，读请求算 `poll`；传输需要更细时传 `phaseOf`。
 */
export function createExchangeRecorder(
  inner: FetchLike,
  options: {
    secrets: readonly string[];
    phaseOf?: (info: { method: string; url: string; seq: number }) => string;
  },
): ExchangeRecorder {
  const head: RedactedExchange[] = [];
  const tail: RedactedExchange[] = [];
  let omitted = 0;
  let seq = 0;
  const pending = new Set<Promise<void>>();

  const sanitize = (value: unknown) =>
    sanitizeProviderExchange(value, { secrets: options.secrets });

  const push = (entry: RedactedExchange): void => {
    const fitted = fitEntry(entry);
    if (head.length < KEEP_EDGE) {
      head.push(fitted);
      return;
    }
    tail.push(fitted);
    if (tail.length > KEEP_EDGE) {
      tail.shift();
      omitted += 1;
    }
  };

  const wrapped: FetchLike = async (input, init) => {
    seq += 1;
    const mySeq = seq;
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const rawUrl = request ? request.url : String(input);
    const url = sanitize(rawUrl) as string;
    const requestHeaders = headersToObject(new Headers(init?.headers ?? request?.headers));
    const contentType = requestHeaders["content-type"] ?? "";
    const base = {
      seq: mySeq,
      phase: (options.phaseOf ?? defaultPhase)({ method, url: rawUrl, seq: mySeq }),
      method,
      url,
    };
    const requestPart = sanitize({
      headers: requestHeaders,
      body: describeRequestBody(init?.body, contentType),
    }) as RedactedExchange["request"];
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      push({
        ...base,
        durationMs: Date.now() - startedAt,
        request: requestPart,
        error: sanitize(error),
      });
      throw error;
    }
    const finish = (async () => {
      const responseContentType = response.headers.get("content-type") ?? "";
      let body: unknown;
      try {
        body = await readResponseBody(response, responseContentType);
      } catch {
        body = { unreadable: true };
      }
      push({
        ...base,
        durationMs: Date.now() - startedAt,
        status: response.status,
        request: requestPart,
        response: sanitize({
          headers: headersToObject(response.headers),
          body,
        }) as RedactedExchange["response"],
      });
    })();
    pending.add(finish);
    await finish;
    pending.delete(finish);
    return response;
  };

  return {
    fetch: wrapped,
    async snapshot() {
      await Promise.all([...pending]);
      const all = [...head, ...tail];
      let dropped = omitted;
      // 整体超过 64 KiB 时从中间往外丢：头尾的信息（首个请求、最终结果）最有诊断价值
      while (all.length > 2 && byteSize(all) > MAX_TOTAL_BYTES) {
        const middle = Math.min(head.length, all.length - 1);
        all.splice(Math.min(middle, all.length - 2), 1);
        dropped += 1;
      }
      return { exchanges: all, omitted: dropped };
    },
  };
}

function defaultPhase(info: { method: string }): string {
  return info.method === "GET" || info.method === "HEAD" ? "poll" : "submit";
}
