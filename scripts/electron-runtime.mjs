/**
 * 固定版 Electron 的路径解析、身份校验与首次准备。
 *
 * 进程角色：库 + CLI。调用方是启动器 `scripts/muvka.mjs`（菜单 1 首次准备、菜单 3 校验后启动）、
 * `scripts/desktop-main.mjs`（读版本号）与 `pnpm desktop:prepare`
 * （`node scripts/electron-runtime.mjs prepare`）。
 * 依据：用户决定 2026-09-20；
 * 只允许首次准备，升级与重装永久禁用，损坏或首次失败只报错、不自动下载。
 * 不变量：`ELECTRON_VERSION` 是全仓唯一版本来源，`package.json` 与 `pnpm-lock.yaml` 由
 * `scripts/runtime-dependency-policy.test.mjs` 锁定为同一版本；receipt 一旦写入永不删除。
 * 路径语义：`layout` 的字段都是宿主文件系统路径（本机状态目录），既不是 data root 也不是 URL。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInstallProcess } from "./install-process.mjs";

// 用户决定 2026-09-20：版本不可变，不提供升级/重装命令，也不做版本查询。
export const ELECTRON_VERSION = "44.9.1";
export const ELECTRON_UPDATES_ALLOWED = false;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 解析本机状态目录下的产品根目录，并顺手把改名前的 `MarkArtLand` 目录迁到 `Muvka`。
 *
 * 固定版 Electron 只在首次准备时下载；改名后如果直接换路径，用户已准备好的运行时会「丢失」，
 * 启动器又禁止重装，所以这里先改名复用。改名失败时继续用旧目录，不让应用起不来。
 */
function productStateRoot(stateRoot) {
  const next = resolve(stateRoot, "Muvka");
  const legacy = resolve(stateRoot, "MarkArtLand");
  if (existsSync(next) || !existsSync(legacy)) return next;
  try {
    renameSync(legacy, next);
    return next;
  } catch {
    return legacy;
  }
}

/**
 * 解析固定版 Electron 的安装根目录与文件路径。
 *
 * 状态目录按平台取：Windows 用 `LOCALAPPDATA`（回退 `~/AppData/Local`），macOS 用
 * `~/Library/Application Support`，Linux 用 `XDG_DATA_HOME`（回退 `~/.local/share`）；
 * 目录名与收据文件名都带版本、平台与架构，不同组合互不覆盖，已准备好的旧版本目录不会被改动。
 * 可执行文件相对路径同样分平台：Windows 是 `electron.exe`，macOS 是
 * `Electron.app/Contents/MacOS/Electron`，Linux 是 `electron`。
 * 平台或架构不在支持列表时抛错；返回的字段都是宿主文件系统路径。
 */
export function electronLayout({
  platform = process.platform,
  arch = process.arch,
  home = homedir(),
  env = process.env,
} = {}) {
  if (!["win32", "darwin", "linux"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new Error(`Unsupported desktop platform: ${platform}/${arch}`);
  }
  const stateRoot =
    platform === "win32"
      ? env.LOCALAPPDATA || join(home, "AppData", "Local")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env.XDG_DATA_HOME || join(home, ".local", "share");
  const root = resolve(productStateRoot(stateRoot), "runtimes");
  const dist = join(root, `electron-${ELECTRON_VERSION}-${platform}-${arch}`);
  const relativeExecutable =
    platform === "win32"
      ? "electron.exe"
      : platform === "darwin"
        ? "Electron.app/Contents/MacOS/Electron"
        : "electron";
  return {
    root,
    dist,
    platform,
    arch,
    executable: join(dist, relativeExecutable),
    receipt: join(root, `electron-install-${ELECTRON_VERSION}-${platform}-${arch}.json`),
  };
}

/**
 * 探针：让固定版 Electron 以 Node 模式自报版本与架构。
 *
 * 用 `ELECTRON_RUN_AS_NODE=1` 让 GUI 二进制只跑脚本、不开窗口；10 秒超时。
 * 二进制不可执行或输出不是合法 JSON 都抛错——重装已禁用，调用方只能报错。
 * 返回 `{ version, arch }`。
 */
export function probeElectron(executable) {
  const result = spawnSync(
    executable,
    ["-e", "console.log(JSON.stringify({version:process.versions.electron,arch:process.arch}))"],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Pinned Electron cannot execute. Reinstallation is disabled.");
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    throw new Error("Invalid Electron identity. Reinstallation is disabled.");
  }
}

/**
 * 校验桌面运行时已按固定版本准备好，返回可执行文件路径。
 *
 * 依次检查：receipt 存在、receipt 的版本/平台/架构与本机一致、状态是 `ready` 且文件在位、
 * 探针身份与期望一致；任一步不满足都抛错并说明不会自动重装。
 * 只读，不下载不安装；前置准备由 {@link prepareElectronOnce} 负责。
 */
export function requirePreparedElectron({ layout = electronLayout(), probe = probeElectron } = {}) {
  if (!existsSync(layout.receipt))
    throw new Error(
      "Desktop runtime is not prepared. Run desktop:prepare once; startup never downloads it.",
    );
  const receipt = JSON.parse(readFileSync(layout.receipt, "utf8"));
  if (
    receipt.version !== ELECTRON_VERSION ||
    receipt.platform !== layout.platform ||
    receipt.arch !== layout.arch
  ) {
    throw new Error(
      "Desktop runtime identity changed. Upgrades and reinstallation are permanently disabled.",
    );
  }
  if (receipt.status !== "ready" || !existsSync(layout.executable)) {
    throw new Error(
      "First desktop preparation is incomplete or runtime files are missing. Automatic retry/reinstallation is disabled.",
    );
  }
  const identity = probe(layout.executable);
  if (identity.version !== ELECTRON_VERSION || identity.arch !== layout.arch) {
    throw new Error(
      "Desktop runtime version/architecture mismatch. Upgrades and reinstallation are disabled.",
    );
  }
  return layout.executable;
}

/**
 * 首次准备固定版 Electron；只执行一次，之后只校验。
 *
 * 幂等：receipt 已存在时直接走 {@link requirePreparedElectron}，不再下载。
 * 并发：receipt 用 `wx` 独占创建，同时充当跨进程串行锁，两次首次安装不会并行下载。
 * 失败语义：目录已存在但没有 receipt 时拒绝覆盖；准备子进程超时（240 秒）、被取消或非零退出
 * 都抛错；receipt 不因失败而删除，保证后续任何命令都不能静默重装。
 * 副作用：在状态目录下写 receipt 并安装 Electron 产物。
 */
export async function prepareElectronOnce({
  layout = electronLayout(),
  runCommand = runInstallProcess,
  probe = probeElectron,
} = {}) {
  if (existsSync(layout.receipt)) return requirePreparedElectron({ layout, probe });
  // 产物在但没有收据：上一次准备被中断或来自手工安装，宁可直接报错也不覆盖。
  if (existsSync(layout.dist))
    throw new Error("Unregistered desktop runtime exists; refusing to overwrite or reinstall it.");
  mkdirSync(layout.root, { recursive: true });
  // 持久收据同时串行化并发首次准备。任何情况下都不要删除它，包括中断之后：
  // 只要收据还在，后续命令就不会悄悄重装。
  writeFileSync(
    layout.receipt,
    JSON.stringify({
      version: ELECTRON_VERSION,
      platform: layout.platform,
      arch: layout.arch,
      status: "preparing",
    }),
    { flag: "wx" },
  );
  const result = await runCommand(
    process.execPath,
    [join(ROOT, "scripts", "prepare-electron-artifact.mjs")],
    {
      cwd: ROOT,
      env: process.env,
      timeoutMs: 240_000,
    },
  );
  if (result.status !== 0 || result.error || result.timedOut || result.cancelled) {
    throw new Error(
      `First Electron preparation did not complete; reinstall is disabled. ${result.error?.message ?? result.stderr ?? "cancelled"}`,
    );
  }
  return requirePreparedElectron({ layout, probe });
}

// 只支持 `prepare` 子命令：升级与重装没有入口，写错参数直接报错。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "prepare")
    throw new Error("Only first-time 'prepare' is supported; update/reinstall are disabled.");
  // 成功时把可执行文件路径打到 stdout（`DESKTOP_RUNTIME_READY <path>`），供外部脚本确认。
  prepareElectronOnce()
    .then((executable) => console.log(`DESKTOP_RUNTIME_READY ${executable}`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
