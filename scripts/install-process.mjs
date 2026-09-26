/**
 * 安装类子进程的执行器：限时、实时回显、可整棵进程树取消。
 *
 * 进程角色：库。调用方只有首次安装路径——`scripts/electron-runtime.mjs` 的准备子进程、
 * `scripts/markartland.mjs` 的依赖 fetch/install 与 SQLite 预编译准备；应用启动路径不用它
 * （启动不安装、不修复依赖）。
 * 失败语义：不抛异常，一律 resolve `{ status, stdout, stderr, timedOut, cancelled, error }`，
 * 由调用方按标志判断；`status` 为 `null` 表示没拿到退出码（spawn 出错或杀树失败）。
 * 平台差异：Windows 不建独立进程组，用 `taskkill /T /F` 杀整棵树；macOS/Linux 用 `detached`
 * 加负 PID 的 `SIGKILL` 杀进程组。
 */
import { spawn, spawnSync } from "node:child_process";

/** 只保留 stdout/stderr 各自末尾 16 KiB 字符的日志，够报错又不会让长安装把内存撑大。 */
const TAIL_LIMIT = 16_384;

/**
 * 执行一条安装或准备命令，返回结果对象而不是抛错。
 *
 * 前置条件：`timeoutMs` 必须是正的有限数；`signal` 已中止时立即返回
 * `{ status: null, cancelled: true }`，不启动进程。
 * 超时、收到 SIGINT/SIGTERM 或 `signal` 中止都会杀掉整棵进程树；杀树失败时不算「取消」，
 * 而是以 `error` 结束并置 `status = null`——此时调用方不得再起一个安装进程。
 * 副作用：把子进程输出实时转发到 `stdout`/`stderr`（可用 `echoOutput` 关掉）。
 */
export function runInstallProcess(
  command,
  args,
  {
    cwd,
    env = process.env,
    shell = false,
    timeoutMs = 120_000,
    echoOutput = true,
    signal,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid install timeout");
  if (signal?.aborted) return Promise.resolve({ status: null, cancelled: true });
  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      windowsHide: true,
      // 非 Windows 建独立进程组，停止时才能用负 PID 一次杀掉整棵树；Windows 没有进程组，
      // 由下面的 taskkill 负责，所以保持附着。
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let out = "";
    let err = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let stopError;
    const stop = () => {
      if (!child.pid || settled) return;
      if (process.platform === "win32") {
        // Windows 没有进程组信号，用 taskkill 带 /T 连子进程一起结束；它自己也有 5 秒上限。
        const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          encoding: "utf8",
          timeout: 5_000,
        });
        if (result.error || result.status !== 0) {
          stopError = new Error(
            `Cannot stop installer tree ${child.pid}; inspect it before retrying.`,
          );
        }
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          // ESRCH 表示进程已经退出，属于正常竞态；其他错误才算停止失败。
          if (error.code !== "ESRCH") stopError = error;
        }
      }
      // 系统没能结束进程时也必须把控制权还给调用方，但不能在可能还活着的安装进程旁边再起一个。
      if (stopError) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(null, stopError);
      }
    };
    const abort = () => {
      cancelled = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      process.removeListener("SIGINT", abort);
      process.removeListener("SIGTERM", abort);
      resolveResult({ status, stdout: out, stderr: err, timedOut, cancelled, error });
    };
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(-TAIL_LIMIT);
      if (echoOutput) stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-TAIL_LIMIT);
      if (echoOutput) stderr.write(chunk);
    });
    child.once("error", (error) => finish(null, error));
    child.once("close", (status) => finish(status));
    signal?.addEventListener("abort", abort, { once: true });
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    // 监听器注册前就已经中止的竞态：补一次 abort，避免命令继续跑。
    if (signal?.aborted) abort();
  });
}
