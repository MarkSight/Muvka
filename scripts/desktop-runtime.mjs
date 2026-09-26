/**
 * 桌面壳的本地服务后端：在独立 Node 进程里准备并托管本地运行时，通过 IPC 向桌面主进程汇报。
 *
 * 进程角色：runtime host（桌面变体）。调用方是 `scripts/desktop-main.mjs`——Electron main 用独立
 * Node spawn 本文件，并靠 stdio 的第 4 个 fd 提供 IPC 通道。
 * 数据通道：本进程 → `runtime-host.mjs`（取运行实例、启动/停止服务）→ 发 `{ type: "ready" | "error" }`。
 * 边界：不开窗口、不加载 Electron、也不准备运行时资源；缺资源只报错，不下载不重建。
 * 平台差异：停止请求三个平台都监听 SIGINT/SIGTERM，但 Windows 下通常收不到（Electron 退出走的是
 * 断 IPC 管道，由 `disconnect` 通知），所以 `disconnect` 是主路径、信号只是兜底。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireRuntimeInstance,
  resolveRuntimeLayout,
  startRuntime,
  stopRuntime,
} from "./runtime-host.mjs";

/**
 * 校验桌面运行所需资源都在位，并确认 SQLite 原生模块能在服务端 Node 下加载。
 *
 * 检查项：随包 Node、Web 的 Next 可执行文件、`.next/BUILD_ID`、db 的 drizzle 迁移日志、
 * skills 的 library 目录；缺任何一项都抛错，本函数不下载也不重建。
 * 这些 `layout` 字段都是宿主文件系统路径。
 */
export function assertDesktopResources(layout) {
  const required = [layout.node, layout.nextBin, join(layout.webDir, ".next", "BUILD_ID")];
  const require = createRequire(join(layout.webDir, "package.json"));
  const dbRoot = resolve(require.resolve("@markartland/db"), "..", "..");
  const skillRoot = resolve(require.resolve("@markartland/skills"), "..");
  required.push(join(dbRoot, "drizzle", "meta", "_journal.json"), join(skillRoot, "library"));
  for (const path of required)
    if (!existsSync(path)) throw new Error(`Desktop runtime resource missing: ${path}`);
  // SQLite 归服务端 Node 所有；Electron 侧不加载、不重编译，这里用内存库探针确认可加载。
  require("better-sqlite3")(":memory:").close();
}

/**
 * 准备运行实例并托管本地服务，然后向父进程发 `ready`。
 *
 * 前置条件：必须跑在独立 Node（非 Electron）下，且父进程提供了 IPC 通道。
 * 副作用：占用 runtime 锁并 spawn Next 服务；进程收到停止请求（IPC 断开、SIGINT/SIGTERM）时
 * 停止服务后退出。
 * 并发：停止逻辑只跑一次；启动途中收到停止请求会在启动完成后立即停
 * （`desktop_closed_during_start`），不会留下孤儿服务。
 */
export async function runDesktopRuntime({ send = (value) => process.send?.(value) } = {}) {
  if (process.versions.electron)
    throw new Error("Desktop backend must run under standalone Node, not Electron");
  const layout = resolveRuntimeLayout();
  assertDesktopResources(layout);
  let runtime;
  let stopping = false;
  // 幂等停止：多个停止来源（断管道、两个信号、子进程退出）只停一次、只退出一次。
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (runtime) await stopRuntime(runtime, "desktop_closed");
    if (runtime) process.exit(0);
  };
  const onStop = () =>
    stop().catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
  process.once("disconnect", onStop);
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  const instance = await acquireRuntimeInstance(layout);
  runtime = await startRuntime(layout, instance);
  // 启动期间就收到停止请求：现在才拿到 runtime，补一次带原因的停止。
  if (stopping) {
    await stopRuntime(runtime, "desktop_closed_during_start");
    process.exit(0);
  }
  // 本地服务自己退出（崩溃或被杀）时通知主进程，让它按启动失败处理。
  runtime.child?.once("exit", () => {
    if (stopping) return;
    send({ type: "error", message: `Local service exited; log: ${layout.logPath}` });
    stop().catch((error) => console.error(error.message));
  });
  send({
    type: "ready",
    origin: runtime.origin,
    logPath: layout.logPath,
    reused: runtime.kind === "reused",
  });
}

// 仅在作为入口直接运行时启动：被 import 时只暴露上面两个函数。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.send) throw new Error("Desktop backend requires its parent IPC channel");
  // 启动失败也要让主进程拿到原因，而不是只留一个退出码；退出码置 1 供外层判断。
  runDesktopRuntime().catch((error) => {
    process.send?.({ type: "error", message: error.message });
    process.exitCode = 1;
    process.disconnect();
  });
}
