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

export function assertDesktopResources(layout) {
  const required = [layout.node, layout.nextBin, join(layout.webDir, ".next", "BUILD_ID")];
  const require = createRequire(join(layout.webDir, "package.json"));
  const dbRoot = resolve(require.resolve("@markartland/db"), "..", "..");
  const skillRoot = resolve(require.resolve("@markartland/skills"), "..");
  required.push(join(dbRoot, "drizzle", "meta", "_journal.json"), join(skillRoot, "library"));
  for (const path of required)
    if (!existsSync(path)) throw new Error(`Desktop runtime resource missing: ${path}`);
  // The actual service Node owns SQLite. Never load or rebuild it in Electron.
  require("better-sqlite3")(":memory:").close();
}

export async function runDesktopRuntime({ send = (value) => process.send?.(value) } = {}) {
  if (process.versions.electron)
    throw new Error("Desktop backend must run under standalone Node, not Electron");
  const layout = resolveRuntimeLayout();
  assertDesktopResources(layout);
  let runtime;
  let stopping = false;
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
  if (stopping) {
    await stopRuntime(runtime, "desktop_closed_during_start");
    process.exit(0);
  }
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.send) throw new Error("Desktop backend requires its parent IPC channel");
  runDesktopRuntime().catch((error) => {
    process.send?.({ type: "error", message: error.message });
    process.exitCode = 1;
    process.disconnect();
  });
}
