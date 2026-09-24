#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT = "markartland";
const LOOPBACK = "127.0.0.1";
const DEFAULT_PORT = 4520;
const START_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 5_000;
/** How long a second launch waits for a first one that is still starting (it may be building). */
const STARTUP_WAIT_MS = 10 * 60_000;
const STARTUP_POLL_MS = 500;
const HEALTH_ATTEMPTS = 3;
/** Placeholder token of a reserved-but-not-yet-healthy lock (see reserveRuntimeLock). */
const STARTING_TOKEN = "starting";
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

export function resolveRuntimeLayout({ root = ROOT, env = process.env, home = homedir() } = {}) {
  const bootstrap = env.MARKARTLAND_BOOTSTRAP_CONFIG || join(home, ".markartland-bootstrap.json");
  let configuredDataRoot = null;
  try {
    const parsed = JSON.parse(readFileSync(bootstrap, "utf8"));
    configuredDataRoot =
      typeof parsed.dataRoot === "string" && parsed.dataRoot.trim() ? parsed.dataRoot : null;
  } catch {}
  const dataRoot = resolve(
    env.MARKARTLAND_DATA_DIR || configuredDataRoot || join(home, ".markartland"),
  );
  const webDir = resolve(env.MARKARTLAND_RUNTIME_WEB_DIR || join(root, "apps", "web"));
  return {
    root,
    dataRoot,
    webDir,
    node: env.MARKARTLAND_RUNTIME_NODE || process.execPath,
    nextBin: join(webDir, "node_modules", "next", "dist", "bin", "next"),
    lockPath: join(dataRoot, "runtime-host.json"),
    logPath: join(dataRoot, "logs", "runtime-host.log"),
  };
}

export function decideNavigation(url, origin) {
  try {
    const parsed = new URL(url);
    if (parsed.origin === origin) return "app";
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? "external" : "deny";
  } catch {
    return "deny";
  }
}

function readLock(layout) {
  try {
    const parsed = JSON.parse(readFileSync(layout.lockPath, "utf8"));
    return parsed?.product === PRODUCT &&
      typeof parsed.pid === "number" &&
      typeof parsed.port === "number"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function requestHealth(port, token, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`http://${LOOPBACK}:${port}/api/runtime/health`, {
      headers: { "x-markartland-runtime-token": token },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.product === PRODUCT && body?.version === VERSION && body?.token === token
      ? body
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Identity probe for reuse: the lock's process must answer as this product with
 * the lock's token. A version difference does NOT block reuse — the running
 * service is the user's live session; the caller reports it as stale instead
 * of failing the launch. A slow first answer is retried before giving up.
 */
async function probeIdentity(port, token, fetchImpl, sleep) {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`http://${LOOPBACK}:${port}/api/runtime/health`, {
        headers: { "x-markartland-runtime-token": token },
        signal: controller.signal,
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.product === PRODUCT && body?.token === token) return body;
      }
    } catch {
      // Not answering yet — retried below.
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < HEALTH_ATTEMPTS - 1) await sleep(STARTUP_POLL_MS);
  }
  return null;
}

const defaultSleep = (ms) => new Promise((resolveDone) => setTimeout(resolveDone, ms));

/**
 * Opening MarkArtLand twice must be idempotent: when a service already runs for
 * this data root it is reused, never rebuilt under (a rebuild wipes the live
 * server's `.next`) and never an error.
 *   - healthy lock owner → `{ kind: "reused", stale }` (stale = older version);
 *   - another launch still starting (placeholder lock, live launcher pid) →
 *     wait for it (it may be building) and reuse the result;
 *   - lock of a dead process → removed, `null` (start a new one);
 *   - live process that cannot prove product identity → error (never adopt or
 *     kill an unknown process).
 */
export async function findReusableRuntime(
  layout,
  {
    fetchImpl = fetch,
    sleep = defaultSleep,
    waitMs = STARTUP_WAIT_MS,
    now = Date.now,
    onWait = () => {},
  } = {},
) {
  const deadline = now() + waitMs;
  let announced = false;
  for (;;) {
    const locked = readLock(layout);
    if (!locked) return null;
    if (!processExists(locked.pid)) {
      rmSync(layout.lockPath, { force: true });
      return null;
    }
    if (locked.token === STARTING_TOKEN) {
      if (now() >= deadline) {
        throw new Error("Another MarkArtLand launch is still starting; try again once it is ready");
      }
      if (!announced) {
        announced = true;
        onWait();
      }
      await sleep(STARTUP_POLL_MS);
      continue;
    }
    const health = await probeIdentity(locked.port, locked.token, fetchImpl, sleep);
    if (health) return { kind: "reused", ...locked, stale: health.version !== VERSION };
    throw new Error("Runtime lock belongs to a live process that does not prove product identity");
  }
}

async function isPortAvailable(port) {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.once("error", () => resolveAvailable(false));
    server.listen({ host: LOOPBACK, port }, () => server.close(() => resolveAvailable(true)));
  });
}

async function choosePort(preferredPort) {
  if (await isPortAvailable(preferredPort)) return preferredPort;
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: LOOPBACK, port: 0 }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

function reserveRuntimeLock(layout) {
  const fd = openSync(layout.lockPath, "wx");
  try {
    writeFileSync(
      fd,
      JSON.stringify({ product: PRODUCT, pid: process.pid, port: 0, token: STARTING_TOKEN }),
      "utf8",
    );
  } finally {
    // The descriptor is intentionally closed before the child is spawned; the
    // file itself is the cross-process reservation.
    closeSync(fd);
  }
}

export async function acquireRuntimeInstance(
  layout,
  { port = DEFAULT_PORT, fetchImpl = fetch, sleep = defaultSleep, waitMs, onWait } = {},
) {
  mkdirSync(layout.dataRoot, { recursive: true });
  for (;;) {
    const reusable = await findReusableRuntime(layout, { fetchImpl, sleep, waitMs, onWait });
    if (reusable) return reusable;
    try {
      reserveRuntimeLock(layout);
    } catch (error) {
      // Another launch reserved between our check and our reservation: wait for
      // it and reuse its service instead of failing.
      if (error?.code === "EEXIST") continue;
      throw error;
    }
    return {
      kind: "new",
      pid: null,
      port: await choosePort(port),
      token: randomBytes(24).toString("hex"),
    };
  }
}

/** Drops a reservation this process made but will not start (e.g. its build failed). */
export function releaseRuntimeReservation(layout, instance) {
  if (instance?.kind !== "new") return;
  const locked = readLock(layout);
  if (locked && locked.pid === process.pid && locked.token === STARTING_TOKEN) {
    rmSync(layout.lockPath, { force: true });
  }
}

function appendLog(layout, value) {
  mkdirSync(dirname(layout.logPath), { recursive: true });
  writeFileSync(layout.logPath, `${new Date().toISOString()} ${value}\n`, {
    encoding: "utf8",
    flag: "a",
  });
}

export async function startRuntime(
  layout,
  instance,
  { timeoutMs = START_TIMEOUT_MS, spawnImpl = spawn, fetchImpl = fetch } = {},
) {
  if (instance.kind === "reused")
    return { ...instance, origin: `http://${LOOPBACK}:${instance.port}`, child: null };
  let child;
  try {
    if (!existsSync(layout.nextBin)) throw new Error(`Runtime resource missing: ${layout.nextBin}`);
    // Bind host is operator-configurable via MARKARTLAND_HOST for remote
    // deployments (matches scripts/next-serve.mjs); health checks, the probed
    // origin, and the port-availability probe below all stay on LOOPBACK since
    // those always run on the same machine regardless of the bind address.
    const bindHost = process.env.MARKARTLAND_HOST || LOOPBACK;
    child = spawnImpl(
      layout.node,
      [layout.nextBin, "start", "-H", bindHost, "-p", String(instance.port)],
      {
        cwd: layout.webDir,
        env: {
          ...process.env,
          MARKARTLAND_DATA_DIR: layout.dataRoot,
          MARKARTLAND_RUNTIME_TOKEN: instance.token,
          MARKARTLAND_RUNTIME_VERSION: VERSION,
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let spawnError;
    child.once?.("error", (error) => {
      spawnError = error;
    });
    let stderr = "";
    child.stdout?.on("data", (chunk) => appendLog(layout, String(chunk).trim()));
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-4000);
      appendLog(layout, String(chunk).trim());
    });
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null)
        throw new Error(`Runtime exited early: ${stderr || child.exitCode}`);
      if (await requestHealth(instance.port, instance.token, fetchImpl)) {
        const owned = {
          product: PRODUCT,
          version: VERSION,
          pid: child.pid,
          port: instance.port,
          token: instance.token,
          createdAt: Date.now(),
        };
        writeFileSync(layout.lockPath, JSON.stringify(owned), "utf8");
        return {
          kind: "owned",
          ...owned,
          origin: `http://${LOOPBACK}:${instance.port}`,
          child,
          logPath: layout.logPath,
          lockPath: layout.lockPath,
        };
      }
      await new Promise((resolveDone) => setTimeout(resolveDone, 250));
    }
    throw new Error(
      `Runtime health timed out; log: ${layout.logPath}; stderr: ${stderr.replaceAll(/token=[^\s]+/g, "token=[redacted]")}`,
    );
  } catch (error) {
    await stopRuntime(
      { kind: "owned", pid: child?.pid, child, lockPath: layout.lockPath },
      "startup_failed",
    );
    throw error;
  }
}

function isMissingProcessError(error) {
  return error && typeof error === "object" && "code" in error && error.code === "ESRCH";
}

export async function stopRuntime(
  instance,
  reason = "shutdown",
  { platform = process.platform, spawnSyncImpl = spawnSync, killImpl = process.kill } = {},
) {
  if (instance.kind === "reused") return;
  if (instance.pid && platform === "win32") {
    const result = spawnSyncImpl("taskkill", ["/PID", String(instance.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && processExists(instance.pid)) {
      throw new Error(`Unable to stop runtime process ${instance.pid}`);
    }
  } else if (instance.pid) {
    try {
      killImpl(instance.pid, "SIGTERM");
    } catch (error) {
      if (!isMissingProcessError(error)) throw error;
    }
  } else if (instance.child && !instance.child.killed) {
    instance.child.kill("SIGTERM");
  }
  if (instance.lockPath) rmSync(instance.lockPath, { force: true });
  return reason;
}

async function main() {
  const layout = resolveRuntimeLayout();
  if (process.argv[2] === "stop") {
    const locked = readLock(layout);
    if (!locked) return;
    if (!(await requestHealth(locked.port, locked.token))) {
      if (processExists(locked.pid))
        throw new Error(
          "Runtime lock belongs to a live process that does not prove product identity",
        );
      rmSync(layout.lockPath, { force: true });
      return;
    }
    await stopRuntime({ kind: "owned", ...locked, lockPath: layout.lockPath }, "host_stop");
    return;
  }
  if (process.argv[2] !== "start")
    throw new Error("Usage: node scripts/runtime-host.mjs <start [port]|stop>");
  const instance = await acquireRuntimeInstance(layout, {
    port: Number(process.argv[3] || DEFAULT_PORT),
  });
  const runtime = await startRuntime(layout, instance);
  console.log(`Runtime ready at http://${LOOPBACK}:${runtime.port}`);
  const crash = (error) => {
    console.error("[runtime-host] uncaught exception:", error);
    stopRuntime({ ...runtime, lockPath: layout.lockPath }, "crash").finally(() => process.exit(1));
  };
  const stop = () => {
    const forceExitTimer = setTimeout(() => process.exit(1), 10000);
    forceExitTimer.unref();
    stopRuntime({ ...runtime, lockPath: layout.lockPath }, "signal")
      .finally(() => process.exit())
      .finally(() => clearTimeout(forceExitTimer));
  };
  process.once("uncaughtException", crash);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(`Runtime startup failed: ${error.message}`);
    process.exitCode = 1;
  });
