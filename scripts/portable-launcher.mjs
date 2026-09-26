/**
 * 便携绿色版的启动入口：校验试用状态 → 复用或启动本地运行时 → 打开系统浏览器。
 *
 * 进程角色：launcher。产物里的 `runtime/boot.cjs` 以 data URL 动态 import 本模块并调用
 * `runPortableLauncher`（源码由 `package-portable.mjs` 压缩内联）；也可以在包内直接
 * `node scripts/portable-launcher.mjs` 运行。只支持 Windows。
 *
 * 试用状态是一份签名过的 JSON，放在 Data Root 下，随 Data Root 一起走；`trial-policy.mjs` 提供
 * 日期判定与文案，打包时它的内容会被内联替换进来（boot 自身从 data URL 运行，解析不到同目录文件）。
 *
 * 不变量：`maxSeenMs` 只前进不后退，回拨超过 5 分钟即拒绝启动；损坏或签名不符的状态文件按
 * 「状态无效」拒绝，而不是当成首次启动（否则删掉文件就能重置试用）。签名密钥就在包内，
 * 这层签名只提高手改成本，不是安全边界。
 */
import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TRIAL_ERROR_CODES, evaluateTrialDate, trialErrorMessage } from "./trial-policy.mjs";

/** 试用状态文件格式版本；读到别的版本按无效处理，不给旧格式留兼容分支。 */
const STATE_VERSION = 1;
/** 允许的系统时间回拨量：NTP 校时或时区切换会带来小抖动，超过 5 分钟视为人为回拨。 */
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;
/** 试用状态文件名，位于 Data Root 下。 */
const STATE_FILE = "trial-state.json";
/** HMAC 密钥的十六进制分片（拼接成一个固定字符串）；只是混淆，不当作秘密。 */
const KEY_PARTS = ["6d61726b", "6172746c", "616e642d", "747269616c"];

/** 试用校验失败：`code` 取自 `TRIAL_ERROR_CODES`，启动日志按 `[code] message` 打印。 */
export class PortableTrialError extends Error {
  /** 名称固定，便于日志与上层按类型识别；message 用 `trialErrorMessage` 的中文文案。 */
  constructor(code) {
    super(trialErrorMessage(code));
    this.name = "PortableTrialError";
    this.code = code;
  }
}

/** 为 `maxSeenMs` 生成签名，覆盖状态版本与时间戳，手改其中任一字段都会对不上。 */
function signatureFor(maxSeenMs) {
  return createHmac("sha256", Buffer.from(KEY_PARTS.join(""), "hex"))
    .update(`${STATE_VERSION}:${maxSeenMs}`)
    .digest("hex");
}

/** 先确认两边都是 64 位十六进制，再用定长比较，避免长度不等时 `timingSafeEqual` 抛错。 */
function signaturesMatch(left, right) {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

/**
 * 读试用状态：文件不存在返回 `null`（首次启动），存在但格式/签名不合法抛 `TRIAL_STATE_INVALID`。
 *
 * 两种「读不到」必须区分：缺失可以初始化，损坏不能当成没跑过。
 */
function readTrialState(path) {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (
      value?.version !== STATE_VERSION ||
      !Number.isSafeInteger(value.maxSeenMs) ||
      value.maxSeenMs < 0 ||
      typeof value.signature !== "string" ||
      !signaturesMatch(value.signature, signatureFor(value.maxSeenMs))
    ) {
      throw new Error("invalid state");
    }
    return value;
  } catch {
    throw new PortableTrialError(TRIAL_ERROR_CODES.stateInvalid);
  }
}

/** 覆盖写入状态文件（目录按需创建）；`maxSeenMs` 是 Unix 毫秒，见 `assertPortableTrial` 的推进规则。 */
function writeTrialState(path, maxSeenMs) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: STATE_VERSION,
      maxSeenMs,
      signature: signatureFor(maxSeenMs),
    }),
    "utf8",
  );
}

/**
 * 校验试用是否允许启动，并推进「见过的最大时间」。
 *
 * 顺序：先按本机日期判定（过期或时钟异常直接抛），再读状态做回拨检测，最后把 `maxSeenMs`
 * 推进到 `max(now, 历史最大值)`——只在确实推进时写盘，避免每次启动都改文件。
 * `dataRoot` 必须是绝对路径（相对路径会把状态写到不可预期的位置，直接 TypeError）。
 * 失败抛 `PortableTrialError`，调用方按 `code` 提示或记录。
 */
export function assertPortableTrial(dataRoot, now = new Date()) {
  if (!isAbsolute(dataRoot)) throw new TypeError("dataRoot must be an absolute path");
  const dateResult = evaluateTrialDate(now);
  if (!dateResult.ok) throw new PortableTrialError(dateResult.code);
  const nowMs = now.getTime();
  const path = join(dataRoot, STATE_FILE);
  const state = readTrialState(path);
  if (state && nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < state.maxSeenMs) {
    throw new PortableTrialError(TRIAL_ERROR_CODES.clockInvalid);
  }
  const maxSeenMs = Math.max(nowMs, state?.maxSeenMs ?? 0);
  if (!state || maxSeenMs !== state.maxSeenMs) writeTrialState(path, maxSeenMs);
  return { ok: true, maxSeenMs };
}

/**
 * 定位应用根目录：优先 `MARKARTLAND_PORTABLE_APP_ROOT`（`runtime/boot.cjs` 启动时设置为包内 app 目录），
 * 否则按「本脚本在 `<appRoot>/scripts` 下」回推一层，便于在仓库里直接运行。
 */
function resolveApplicationRoot() {
  const configured = process.env.MARKARTLAND_PORTABLE_APP_ROOT;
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
 * 便携包的主流程：校验试用 → 复用或启动运行时 → 打开浏览器，然后守着子进程直到退出。
 *
 * `runtime-host.mjs` 从包里动态 import（不是仓库依赖），并通过环境变量告诉它用包内自带的 node 与
 * `apps/web` 目录，Data Root 沿用宿主布局（试用状态就读这里）。`MARKARTLAND_NO_BROWSER=1` 时不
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
      MARKARTLAND_RUNTIME_NODE: process.execPath,
      MARKARTLAND_RUNTIME_WEB_DIR: join(appRoot, "apps", "web"),
    },
  });
  assertPortableTrial(layout.dataRoot);
  const instance = await runtimeModule.acquireRuntimeInstance(layout);
  const runtime = await runtimeModule.startRuntime(layout, instance);
  console.log(`MARKARTLAND_READY ${runtime.origin}`);
  if (process.env.MARKARTLAND_NO_BROWSER !== "1") openSystemBrowser(runtime.origin);
  if (!runtime.child) return runtime;
  const cleanup = () => runtimeModule.stopRuntime(runtime, "portable_launcher_exit");
  process.once("SIGINT", () => cleanup().finally(() => process.exit(0)));
  process.once("SIGTERM", () => cleanup().finally(() => process.exit(0)));
  await new Promise((resolveDone) => runtime.child.once("exit", resolveDone));
  return runtime;
}

// 只在被直接执行时启动。先判 `file:` 是因为 boot.cjs 从 data URL import 本模块，
// 那种情况下 `fileURLToPath` 会抛错；用 data URL 加载时由 boot.cjs 显式调用 runPortableLauncher。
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
