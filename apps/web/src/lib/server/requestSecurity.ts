/**
 * 变更请求的入口防线：Host/Origin 校验、请求体大小上限、Content-Type 白名单、原生音视频 MIME
 * 白名单、客户端 IP 解析，以及一个统一的有界 body 读取器。
 *
 * 防的是什么：应用没有 CSRF token 体系，真正的边界是「只有 loopback 能访问这个服务」；远端部署要由运维
 * 显式配置 `MARKARTLAND_ALLOWED_HOSTS` 才放宽，而且不能变成默认值——一旦默认放开，这道边界就不成立了。
 * 判据（`validateMutationMetadata`，只对 POST/PUT/PATCH/DELETE 生效）：
 *   1. Host 头（缺失时退回请求 URL）必须是 loopback，否则 403 `invalid_host`；
 *   2. 带 Origin 时必须与目标 Host 同源（允许的 hostname、端口与协议一致），否则 403 `invalid_origin`；
 *      没有 Origin 却有 `sec-fetch-site` 也拒绝——浏览器跨站请求会带它，缺 Origin 是可疑形态；
 *   3. `content-length` 必须是非负安全整数且不超过 `API_MUTATION_MAX_BYTES`，否则 413 `payload_too_large`；
 *   4. 声明了 body（`content-length > 0` 或有 `transfer-encoding`）时 Content-Type 必须是
 *      `application/json` 或 `multipart/form-data`，否则 400 `invalid_content_type`。
 * 体读取：`readBodyBytes` 边读边计数，超限立即停手，不排空流——排空会一直等攻击者控制的 EOF。
 */

/** 变更请求体的默认上限，单位字节（32 MiB）；JSON 与 multipart 读取都以它兜底。 */
export const API_MUTATION_MAX_BYTES = 32 * 1024 * 1024;
/** 登录/注册请求体上限，单位字节（16 KiB）；登录体只有账号密码，刻意压小。 */
export const LOGIN_BODY_MAX_BYTES = 16 * 1024;
/** 登录限流阈值，单位「次」；窗口内达到即拒绝，见 `loginRateLimit.ts`。 */
export const LOGIN_ATTEMPT_LIMIT = 5;
/** 登录限流窗口，单位 ms（5 分钟）；从该维度第一次尝试起算的固定窗口。 */
export const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;

/**
 * 原生音视频参考的上限（2026-09-11）：音频参考（人声样本、BGM、音效）50 MB，带音轨的视频参考 200 MB
 * （参考片段更长）。
 *
 * 它们与 `maxBytesForMediaKind` 一起供端点按媒体种类选上限，是 `API_MUTATION_MAX_BYTES` 之外的补充；
 * 旧的变更接口仍用 32 MB 默认。
 */
export const AUDIO_REFERENCE_MAX_BYTES = 50 * 1024 * 1024;
/** 带音轨的视频参考上限，单位字节（200 MB）。 */
export const VIDEO_REFERENCE_MAX_BYTES = 200 * 1024 * 1024;

/**
 * 允许的原生音频 MIME 类型（比较前先 trim + 转小写）。
 * 补齐原有 application/json 与 multipart/form-data 检查之外的音视频形态。
 */
export const NATIVE_AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/x-m4a",
  "audio/mp4",
] as const;

/** 允许的原生视频 MIME 类型（可能带音轨）；比较前先 trim + 转小写。 */
export const NATIVE_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/x-matroska",
] as const;

/** 统一的拒绝结果：`code` 稳定可断言，`status` 是对应 HTTP 状态，调用方直接照它构造响应。 */
export type RequestSecurityError = {
  code:
    | "invalid_host"
    | "invalid_origin"
    | "invalid_content_type"
    | "payload_too_large"
    | "invalid_media_type";
  status: 400 | 403 | 413 | 415;
};

/** 需要元数据校验的变更方法；GET/HEAD 等无副作用方法直接放行。 */
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * 读 `MARKARTLAND_ALLOWED_HOSTS`：逗号分隔的主机名白名单（不含 scheme 与端口）。
 *
 * 只在运维显式 opt-in 放宽 loopback 限制时使用（例如部署在私有 ACL 网络里）；未设时行为与
 * loopback-only 完全一致。
 */
function allowedRemoteHosts(): ReadonlySet<string> {
  const raw = process.env.MARKARTLAND_ALLOWED_HOSTS ?? "";
  return new Set(
    raw
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  );
}

/** 本机地址（含 IPv6 环回的 URL 写法 `[::1]`）或白名单里的远端主机才算通过。 */
function isLoopbackHost(hostname: string): boolean {
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") return true;
  return allowedRemoteHosts().has(hostname);
}

/** 把 Host 头按 URL 解析，复用 URL 的 hostname 规范化；解析失败返回 `null`，调用方按非法 Host 处理。 */
function parseHost(value: string): URL | null {
  try {
    return new URL(`http://${value}`);
  } catch {
    return null;
  }
}

/**
 * 校验变更请求的元数据，返回第一个命中的拒绝原因；`null` 表示通过。
 *
 * 非变更方法直接返回 `null`。四类判据与错误 code 见文件头。注意它只校验声明值：真正的请求体上限
 * 由读取器（`readJsonBody`/`readFormDataBody`）保证，这里拦的是声明了超限或非法 Content-Type 的请求。
 */
export function validateMutationMetadata(request: Request): RequestSecurityError | null {
  if (!MUTATION_METHODS.has(request.method.toUpperCase())) return null;
  const requestUrl = new URL(request.url);
  const hostHeader = request.headers.get("host");
  const parsedHost = hostHeader ? parseHost(hostHeader) : requestUrl;
  if (!parsedHost || !isLoopbackHost(parsedHost.hostname)) {
    return { code: "invalid_host", status: 403 };
  }

  const origin = request.headers.get("origin");
  if (origin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return { code: "invalid_origin", status: 403 };
    }
    if (
      !isLoopbackHost(parsedOrigin.hostname) ||
      parsedOrigin.hostname !== parsedHost.hostname ||
      parsedOrigin.port !== requestUrl.port ||
      parsedOrigin.protocol !== requestUrl.protocol
    ) {
      return { code: "invalid_origin", status: 403 };
    }
  } else if (request.headers.has("sec-fetch-site")) {
    return { code: "invalid_origin", status: 403 };
  }

  const lengthHeader = request.headers.get("content-length");
  const contentLength = lengthHeader ? Number(lengthHeader) : 0;
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    return { code: "payload_too_large", status: 413 };
  }
  if (contentLength > API_MUTATION_MAX_BYTES) {
    return { code: "payload_too_large", status: 413 };
  }

  const hasDeclaredBody = contentLength > 0 || request.headers.has("transfer-encoding");
  const contentType = request.headers.get("content-type") ?? "";
  const acceptsBody =
    contentType.startsWith("application/json") || contentType.startsWith("multipart/form-data");
  if (hasDeclaredBody && !acceptsBody) {
    return { code: "invalid_content_type", status: 400 };
  }
  return null;
}

/**
 * 严格读取 JSON body：Content-Type 必须以 `application/json` 开头，body 走有界读取。
 *
 * Content-Type 不对抛 `RequestBodyError`（`invalid_content_type`，400）；超限抛 `payload_too_large`（413）；
 * 解析失败抛 `invalid_json`（400）。需要容忍旧客户端缺 Content-Type 时用 {@link readJsonBodyOrNull}。
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new RequestBodyError("invalid_content_type", 400);
  }
  const bytes = await readBodyBytes(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new RequestBodyError("invalid_json", 400);
  }
}

/**
 * 读取 multipart body：Content-Type 必须以 `multipart/form-data` 开头（否则 400），
 * 并走与 JSON 变更相同的受限流路径，默认上限 `API_MUTATION_MAX_BYTES`。
 *
 * 解析交给 `Response.formData()`；它自己抛的错误不包装成 `RequestBodyError`，调用方要一起接住。
 */
export async function readFormDataBody(
  request: Request,
  maxBytes = API_MUTATION_MAX_BYTES,
): Promise<FormData> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data")) {
    throw new RequestBodyError("invalid_content_type", 400);
  }
  const bytes = await readBodyBytes(request, maxBytes);
  const body = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Response(body, { headers: { "content-type": contentType } }).formData();
}

/**
 * 有界读取整个 body，返回拼接后的字节；累计超过 `maxBytes` 抛 413。
 *
 * 没有 body 时抛 `invalid_json`（400）。超限时立即抛错、不排空剩余流：取消会与 undici 的 multipart
 * 生产端竞态，排空则会一直等攻击者控制的 EOF；`finally` 里释放 reader lock，让响应能马上返回，
 * 未读数据靠背压顶住，直到连接结束。
 */
async function readBodyBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) throw new RequestBodyError("invalid_json", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // 立刻停止拉取。取消会与 undici 的 multipart 生产端竞态；排空则会无限等攻击者控制的 EOF。
        // 下面在 finally 里释放 reader，响应即可返回；未读数据由背压顶住直到连接结束。
        throw new RequestBodyError("payload_too_large", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * 路由友好的有界 JSON 读取器：body 不合法或超限时返回 `null`，其余异常照抛。
 *
 * 路由把 `null` 当成「没有可解析的 body」交给 zod 处理，与旧路由的 invalid_input 行为一致；
 * 流始终在 JSON 解析能分配无界内存之前被截断。
 * Content-Type 缺失或 `text/plain` 时直接解析字节（兼容直接调用与旧 API 客户端；生产环境里中间件
 * 已经在到达这里之前拒绝声明为非 JSON 的 body）。
 */
export async function readJsonBodyOrNull(
  request: Request,
  maxBytes = API_MUTATION_MAX_BYTES,
): Promise<unknown> {
  try {
    // 直接调用路由、以及旧 API 客户端不带 Content-Type：中间件在生产环境会先拒绝声明为非 JSON 的 body。
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType || contentType.startsWith("text/plain")) {
      const bytes = await readBodyBytes(request, maxBytes);
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    return await readJsonBody(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyError || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** 有界读取失败的错误类型：`code` 稳定、`status` 是 400/413，调用方据此区分 body 问题与其它异常。 */
export class RequestBodyError extends Error {
  /** 把 `code` 与 `status` 暴露为只读属性；`message` 就是 code，便于日志里直接看。 */
  constructor(
    readonly code: "invalid_content_type" | "invalid_json" | "payload_too_large",
    readonly status: 400 | 413,
  ) {
    super(code);
  }
}

// ── 原生音视频媒体类型校验（2026-09-11） ─────────────────────────────────────────────

/**
 * 校验 MIME 是不是允许的原生音频类型；通过返回 `null`，否则返回 415 `invalid_media_type`。
 *
 * 比较前对入参 trim 并转小写，所以调用方不用自己归一。
 */
export function validateNativeAudioMime(mimeType: string): RequestSecurityError | null {
  const normalized = mimeType.toLowerCase().trim();
  if ((NATIVE_AUDIO_MIME_TYPES as readonly string[]).includes(normalized)) return null;
  return {
    code: "invalid_media_type",
    status: 415,
  };
}

/**
 * 校验 MIME 是不是允许的原生视频类型（可能带音轨）；通过返回 `null`，否则返回 415 `invalid_media_type`。
 */
export function validateNativeVideoMime(mimeType: string): RequestSecurityError | null {
  const normalized = mimeType.toLowerCase().trim();
  if ((NATIVE_VIDEO_MIME_TYPES as readonly string[]).includes(normalized)) return null;
  return {
    code: "invalid_media_type",
    status: 415,
  };
}

/**
 * 按媒体种类选上传上限，单位字节：`audio` → 50 MB、`video` → 200 MB、其余 → 默认 32 MB。
 *
 * 未知 kind 走默认值，不会因为拼错而放开上限。
 */
export function maxBytesForMediaKind(mediaKind: string): number {
  switch (mediaKind) {
    case "audio":
      return AUDIO_REFERENCE_MAX_BYTES;
    case "video":
      return VIDEO_REFERENCE_MAX_BYTES;
    default:
      return API_MUTATION_MAX_BYTES;
  }
}

/**
 * 取客户端 IP，用于登录限流与审计。
 *
 * 默认恒返回 `127.0.0.1`：应用只监听 loopback，转发头是调用方可控的。只有运维显式设置
 * `MARKARTLAND_TRUST_PROXY=1`（前面确实有可信代理）时才读 `x-forwarded-for` 的第一段或 `x-real-ip`，
 * 否则伪造这个头就能绕过按 IP 的限流维度。
 */
export function clientIp(req: Request): string {
  // 应用只监听 loopback；转发头在运维显式放置可信代理之前都不可信，不能让它悄悄变成限流旁路。
  if (process.env.MARKARTLAND_TRUST_PROXY !== "1") return "127.0.0.1";
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "127.0.0.1"
  );
}
