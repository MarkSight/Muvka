/**
 * `scripts/security-headers.mjs` 的类型声明，供 `apps/web/next.config.ts` 读取静态安全响应头配置。
 *
 * 这里只有类型，运行实现与逐条头的说明见 `.mjs`；CSP 的 nonce 由 middleware 逐请求下发，不在本配置内。
 */

/** 一条 Next.js `headers()` 配置项。 */
export interface SecurityHeaderEntry {
  /** 路由模式（URL 路由，不是宿主文件系统路径），`/:path*` 覆盖应用全部路径。 */
  source: string;
  /** 该路径下逐项下发的响应头。 */
  headers: Array<{ key: string; value: string }>;
}

/** 返回静态安全响应头配置；返回数组直接交给 `next.config.ts` 的 `headers()`。 */
export function securityHeadersConfig(): SecurityHeaderEntry[];
