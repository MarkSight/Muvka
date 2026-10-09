/**
 * Web 构建输出目录的避让决策：运行实例存活时不写 `apps/web/.next`，改道 `.next-verify`。
 *
 * 消费方：`next-build.mjs`（validate / turbo / 启动器构建的统一入口）与 `package-portable.mjs`
 * （打包构建、拷贝与打包后清理共用同一目录）。判定依据是 `runtime-host.mjs` 的运行实例锁，
 * 本模块只读，不创建、不修改、不删除锁。
 * 边界：判定失败开放——读不到锁、env 缺失都按「无实例」处理，构建绝不因避让检查而失败。
 * 历史：2026-10-09 validate 在运行实例存活时覆盖 `.next`，浏览器请求旧 hash chunk 得到
 * ChunkLoadError；见 docs/fixlog/2026-10-09-build-overwrites-serving-next.md。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findServingRuntimeLock, resolveRuntimeLayout } from "./runtime-host.mjs";

/** 运行实例存活时构建改道的目标目录；已在 `.gitignore` 与启动器构建输入忽略清单中登记。 */
export const SERVING_INSTANCE_DIST_DIR = ".next-verify";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 解析本次 Web 构建应使用的输出目录名。
 *
 * 同时满足以下三条才改道：运行实例锁存在且锁内 pid 存活；锁的 `webDir` 与构建 cwd 是同一
 * 目录（便携包等别的树的实例不拦本树构建）；请求的目录是默认 `.next`（调用方显式给了
 * `MARKARTLAND_NEXT_DIST_DIR` 就照用，它已经是隔离意图）。
 * 返回 `{ distDir, servingLock }`；`servingLock` 为 `null` 表示未改道，`distDir` 即请求值。
 */
export function resolveWebBuildDistDir({ cwd = process.cwd(), env = process.env } = {}) {
  const requested = env.MARKARTLAND_NEXT_DIST_DIR?.trim() || ".next";
  const layout = resolveRuntimeLayout({ root: REPOSITORY_ROOT, env });
  const lock = findServingRuntimeLock(layout);
  const servingThisTree =
    lock !== null && resolve(layout.webDir) === resolve(cwd) && requested === ".next";
  if (!servingThisTree) return { distDir: requested, servingLock: null };
  return { distDir: SERVING_INSTANCE_DIST_DIR, servingLock: lock };
}
