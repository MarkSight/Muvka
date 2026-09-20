import { spawn, spawnSync } from "node:child_process";

const TAIL_LIMIT = 16_384;

// Installation only: bounded wall time (even when a server trickles bytes), live
// progress, and whole-tree cancellation. Never used by application startup.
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
          if (error.code !== "ESRCH") stopError = error;
        }
      }
      // A failed OS termination must still return control, but must not start
      // another installer alongside a potentially live process.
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
    if (signal?.aborted) abort();
  });
}
