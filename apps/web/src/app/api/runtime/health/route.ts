/**
 * runtime host 的握手端点：让宿主在考虑复用某个 loopback 端口上的进程之前，确认它是不是本产品。
 *
 * 数据通道：`scripts/runtime-host.mjs` 的端口探测 → 本路由；宿主从 `MARKARTLAND_RUNTIME_TOKEN`
 * 取期望值，与启动时注入子进程的环境变量比对。
 * 边界：刻意不碰数据库，也不做任何业务健康判定——只回答「这个进程认不认这个 token」；
 * 依赖不可用时希望探测尽早失败，而不是先卡在 DB 上。
 * 不变量：token 用定时安全比较；没有配置 token（例如直接 `next dev`）一律 403，不是 500。
 * 降级信号：返回体带进程自报的 `version`，便于宿主在版本不匹配时重启而不是复用。
 * 被 `scripts/security-policy.test.mjs` 按源码文本扫描：作为负向安全 fixture，要求文件存在且非空。
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

/**
 * 校验 runtime token 并回报产品标识与版本。
 *
 * 鉴权与隔离：不需要用户会话，靠 `x-markartland-runtime-token` 请求头与
 * `MARKARTLAND_RUNTIME_TOKEN` 环境变量做定时安全比对；loopback 之外的调用方没有这个 token。
 * 成功返回 `{ product, version, token }`；`version` 取 `MARKARTLAND_RUNTIME_VERSION`，
 * 缺省回退一个内置版本号。
 * 错误：环境变量缺失、请求头缺失或长度/内容不符，统一 403 `runtime_identity_required`。
 * 副作用：无，只读环境变量，也不访问数据库。
 */
export function GET(request: Request) {
  const expectedToken = process.env.MARKARTLAND_RUNTIME_TOKEN;
  const actualToken = request.headers.get("x-markartland-runtime-token");
  if (!expectedToken) {
    return NextResponse.json({ error: "runtime_identity_required" }, { status: 403 });
  }
  const actual = Buffer.from(actualToken ?? "");
  const expected = Buffer.from(expectedToken);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return NextResponse.json({ error: "runtime_identity_required" }, { status: 403 });
  }
  return NextResponse.json({
    product: "markartland",
    version: process.env.MARKARTLAND_RUNTIME_VERSION ?? "0.2.23",
    token: actualToken,
  });
}
