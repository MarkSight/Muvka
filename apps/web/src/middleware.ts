/**
 * 边缘 middleware：每个请求依次过试用期判定、变更请求元数据校验、CSP 响应头与请求级 nonce 注入。
 *
 * 为什么放在这一层：这三件事都要在路由处理器之前生效，而且必须覆盖不经过 handler 的请求（页面、静态资源、
 * 重定向）；CSP 的 per-request nonce 也得在框架渲染前交给它，见 `app/layout.tsx` 读 `x-nonce`。
 * 边界：不做鉴权、不查库、不改业务数据——权限与项目隔离在 route 层的 `requireProject` 等处。
 * 不变量：
 *   1. 请求头注入 `x-nonce` 与 CSP，响应头同时回写 CSP：页面读前者，浏览器执行后者。
 *   2. 试用判定只在 trial 版本生效；变更校验（`validateMutationMetadata`）只对写方法（POST/PUT/PATCH/
 *      DELETE）生效，具体判据与错误 code 见 `lib/server/requestSecurity.ts` 的文件头，本文件只是调用点。
 * 被 `apps/web/src/lib/server/contentSecurityPolicy.test.ts` 与 `scripts/security-policy.test.mjs` 按源码文本
 * 扫描：脚本来源必须保住 per-request nonce 与 `'strict-dynamic'`；eval 放行只能由下面那个
 * `NODE_ENV` 判断的常量给出（生产构建不得携带）；`validateMutationMetadata` 的调用字面必须保留。
 */

import { validateMutationMetadata } from "@/lib/server/requestSecurity";
import { type NextRequest, NextResponse } from "next/server";
import {
  evaluateTrialDate,
  shouldEnforceTrial,
  trialErrorMessage,
} from "../../../scripts/trial-policy.mjs";

/**
 * 生成请求级 nonce：16 字节随机数的 base64。
 *
 * Next.js 会读前向的 CSP 头，并把这个 nonce 加到框架注入的 inline 与外链 `<script>` 上，
 * 这样就能继续用 `'strict-dynamic'` 而不放开 inline 脚本。
 */
function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * 开发环境的 eval 放行。
 *
 * Next 的 dev server 要用 `eval` 执行 HMR/刷新运行时；没有这条放行，dev 构建加载完 chunk 就死在第一次
 * eval 上，React 永远不水合、页面看着正常但所有控件都不响应。生产构建里没有 eval，所以线上的策略不受影响。
 */
const DEV_SCRIPT_SRC = process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'";

/**
 * 拼出完整的 CSP。
 *
 * 逐项取舍：`frame-ancestors` 与 `object-src` 关掉被嵌套与插件；样式允许 inline（`style-src`）；
 * 图片与媒体额外允许 `data:` 与 `blob:`，给页面里 `URL.createObjectURL` 生成的预览与下载地址用；
 * 连接与 worker 只允许同源（worker 另加 `blob:`）。
 */
function buildCsp(nonce: string): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${DEV_SCRIPT_SRC}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
  ].join("; ");
}

/**
 * 试用期已结束时的 403。
 *
 * `/api/` 下的请求回 JSON（`{ error: code }`，code 是 `scripts/trial-policy.mjs` 里的稳定值），
 * 页面请求回一段自带样式的静态 HTML——此时不该再走应用渲染，也不该让用户看到半截界面。
 */
function expiredTrialResponse(request: NextRequest, code: string) {
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: code }, { status: 403 });
  }
  const message = trialErrorMessage(code);
  return new NextResponse(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MarkArtLand 试用版</title><body style="font-family:system-ui;padding:48px"><h1>试用期已结束</h1><p>${message}</p><code>${code}</code></body></html>`,
    { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

/**
 * 一次请求的完整处理链：试用判定 → 变更元数据校验 → 注入 nonce 与 CSP。
 *
 * 顺序有讲究：试用过期直接短路，不再做后面的校验；`edition` 与 `now` 走参数是为了让测试能注入，
 * 线上调用点见 {@link middleware}。
 */
export function middlewareForEdition(
  request: NextRequest,
  edition: string | undefined,
  now = new Date(),
) {
  if (shouldEnforceTrial(edition)) {
    const trial = evaluateTrialDate(now);
    if (!trial.ok) return expiredTrialResponse(request, trial.code);
  }
  const error = validateMutationMetadata(request);
  if (error) {
    return NextResponse.json({ error: error.code }, { status: error.status });
  }

  const nonce = generateNonce();
  const csp = buildCsp(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

/**
 * Next.js 的 middleware 入口；版本号取自 `NEXT_PUBLIC_MARKARTLAND_EDITION`（非 trial 即不判试用）。
 */
export function middleware(request: NextRequest) {
  return middlewareForEdition(request, process.env.NEXT_PUBLIC_MARKARTLAND_EDITION);
}

/** 匹配所有路径——CSP 与 nonce 必须覆盖每个响应，静态资源也不例外。 */
export const config = { matcher: "/:path*" };
