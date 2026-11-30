/**
 * 便携绿色版的启动入口：复用或启动本地运行时 → 打开系统浏览器。
 *
 * 进程角色：launcher。产物里的 `runtime/boot.cjs` 动态 import 包内 `app/scripts/portable-launcher.mjs`
 * 并调用 `runPortableLauncher`；也可以在包内直接 `node scripts/portable-launcher.mjs` 运行。
 * 只支持 Windows。
 */
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * 定位应用根目录：优先 `MUVKA_PORTABLE_APP_ROOT`（`runtime/boot.cjs` 启动时设置为包内 app 目录），
 * 否则按「本脚本在 `<appRoot>/scripts` 下」回推一层，便于在仓库里直接运行。
 */
function resolveApplicationRoot() {
  const configured = process.env.MUVKA_PORTABLE_APP_ROOT;
  if (configured) return resolve(configured);
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * 用系统默认浏览器打开地址（Windows 的 `start` 需要空标题参数占位）。
 *
 * detached + ignore stdio：浏览器是独立进程，launcher 不等它、也不随它退出。
 */
function openSystemBrowser(url) {
  return spawn("cmd", ["/d", "/s", "/c", "start", "", url], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
}

/**
 * 便携包的主流程：复用或启动运行时 → 打开浏览器，然后守着子进程直到退出。
 *
 * `runtime-host.mjs` 从包里动态 import（不是仓库依赖），并通过环境变量告诉它用包内自带的 node 与
 * `apps/web` 目录，Data Root 沿用宿主布局。`MUVKA_NO_BROWSER=1` 时不
 * 开浏览器，供自动化与无桌面环境使用。复用已有服务时 `child` 为 null，立即返回不守着。
 * 收到 SIGINT/SIGTERM 先停运行时再退出；正常退出路径返回运行实例。
 */
export async function runPortableLauncher({ appRoot = resolveApplicationRoot() } = {}) {
  if (process.platform !== "win32") throw new Error("This portable package supports Windows only");
  const runtimeModule = await import(pathToFileURL(join(appRoot, "scripts", "runtime-host.mjs")));
  const layout = runtimeModule.resolveRuntimeLayout({
    root: appRoot,
    env: {
      ...process.env,
      MUVKA_RUNTIME_NODE: process.execPath,
      MUVKA_RUNTIME_WEB_DIR: join(appRoot, "apps", "web"),
    },
  });
  const instance = await runtimeModule.acquireRuntimeInstance(layout);
  const runtime = await runtimeModule.startRuntime(layout, instance);
  console.log(`MUVKA_READY ${runtime.origin}`);
  if (process.env.MUVKA_NO_BROWSER !== "1") openSystemBrowser(runtime.origin);
  if (!runtime.child) return runtime;
  const cleanup = () => runtimeModule.stopRuntime(runtime, "portable_launcher_exit");
  process.once("SIGINT", () => cleanup().finally(() => process.exit(0)));
  process.once("SIGTERM", () => cleanup().finally(() => process.exit(0)));
  await new Promise((resolveDone) => runtime.child.once("exit", resolveDone));
  return runtime;
}

// 只在被直接执行时启动；被 boot.cjs import 时由它显式调用 runPortableLauncher。
if (
  import.meta.url.startsWith("file:") &&
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runPortableLauncher().catch((error) => {
    console.error(`[${error.code ?? "PORTABLE_START_FAILED"}] ${error.message}`);
    process.exitCode = 1;
  });
}
