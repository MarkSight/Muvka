import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TRIAL_ERROR_CODES, evaluateTrialDate, trialErrorMessage } from "./trial-policy.mjs";

const STATE_VERSION = 1;
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;
const STATE_FILE = "trial-state.json";
const KEY_PARTS = ["6d61726b", "6172746c", "616e642d", "747269616c"];

export class PortableTrialError extends Error {
  constructor(code) {
    super(trialErrorMessage(code));
    this.name = "PortableTrialError";
    this.code = code;
  }
}

function signatureFor(maxSeenMs) {
  return createHmac("sha256", Buffer.from(KEY_PARTS.join(""), "hex"))
    .update(`${STATE_VERSION}:${maxSeenMs}`)
    .digest("hex");
}

function signaturesMatch(left, right) {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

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

function resolveApplicationRoot() {
  const configured = process.env.MARKARTLAND_PORTABLE_APP_ROOT;
  if (configured) return resolve(configured);
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function openSystemBrowser(url) {
  return spawn("cmd", ["/d", "/s", "/c", "start", "", url], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
}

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
