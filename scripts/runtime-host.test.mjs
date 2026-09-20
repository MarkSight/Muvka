import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireRuntimeInstance,
  decideNavigation,
  resolveRuntimeLayout,
  startRuntime,
  stopRuntime,
} from "./runtime-host.mjs";

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

test("runtime layout preserves Data Root precedence", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const home = join(root, "home");
  const bootstrap = join(root, "bootstrap.json");
  writeFileSync(bootstrap, JSON.stringify({ dataRoot: join(root, "bootstrap-data") }));
  assert.equal(
    resolveRuntimeLayout({ root, home, env: { MARKARTLAND_BOOTSTRAP_CONFIG: bootstrap } }).dataRoot,
    join(root, "bootstrap-data"),
  );
  assert.equal(
    resolveRuntimeLayout({
      root,
      home,
      env: {
        MARKARTLAND_BOOTSTRAP_CONFIG: bootstrap,
        MARKARTLAND_DATA_DIR: join(root, "env-data"),
      },
    }).dataRoot,
    join(root, "env-data"),
  );
});

test("navigation keeps only the exact origin in-app", () => {
  const origin = "http://127.0.0.1:4520";
  assert.equal(decideNavigation(`${origin}/p/one`, origin), "app");
  assert.equal(decideNavigation("https://example.test", origin), "external");
  assert.equal(decideNavigation("mailto:test@example.test", origin), "external");
  assert.equal(decideNavigation("http://localhost:4520", origin), "external");
  assert.equal(decideNavigation("file:///secret", origin), "deny");
  assert.equal(decideNavigation("not a url", origin), "deny");
});

test("regression: runtime host reuses only a lock that proves product identity（2026-08-12；fixlog: docs/fixlog/20260812-runtime-host-test-version-drift.md）", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 4567, token: "trusted" }),
  );
  const reused = await acquireRuntimeInstance(layout, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ product: "markartland", version: PACKAGE_VERSION, token: "trusted" }),
        { status: 200 },
      ),
  });
  assert.equal(reused.kind, "reused");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 4567, token: "wrong" }),
  );
  await assert.rejects(
    () =>
      acquireRuntimeInstance(layout, {
        fetchImpl: async () => new Response("no", { status: 403 }),
      }),
    /does not prove product identity/,
  );
});

test("runtime host selects a dynamic loopback port without touching an unrelated listener", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  const listener = createServer();
  try {
    await new Promise((resolveReady, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolveReady);
    });
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("environment forbids loopback listeners");
      return;
    }
    throw error;
  }
  const occupied = listener.address().port;
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
  const instance = await acquireRuntimeInstance(layout, { port: occupied });
  assert.equal(instance.kind, "new");
  assert.notEqual(instance.port, occupied);
  assert.equal(listener.listening, true);
  await new Promise((resolveDone) => listener.close(resolveDone));
});

test("regression: importing runtime host does not install process-global crash handlers（2026-09-13 提交验证异常处理修复）", async () => {
  const before = process.listenerCount("uncaughtException");
  await import(`./runtime-host.mjs?listener-regression=${Date.now()}`);
  assert.equal(process.listenerCount("uncaughtException"), before);
});

test("regression: runtime host binds MARKARTLAND_HOST for remote deployments but keeps health checks and origin on loopback（2026-09-05；start-web silently bound 127.0.0.1 on a remote server despite MARKARTLAND_HOST=0.0.0.0 being set, because it never read the variable — matching scripts/next-serve.mjs, which does）", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
  mkdirSync(join(layout.webDir, "node_modules", "next", "dist", "bin"), { recursive: true });
  writeFileSync(layout.nextBin, "");
  const previousHost = process.env.MARKARTLAND_HOST;
  process.env.MARKARTLAND_HOST = "0.0.0.0";
  try {
    let spawnedArgs;
    const runtime = await startRuntime(
      layout,
      { kind: "new", port: 4520, token: "t" },
      {
        spawnImpl: (_command, args) => {
          spawnedArgs = args;
          return { exitCode: null, stdout: { on() {} }, stderr: { on() {} } };
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ product: "markartland", version: PACKAGE_VERSION, token: "t" }),
            { status: 200 },
          ),
      },
    );
    assert.deepEqual(spawnedArgs.slice(2, 4), ["-H", "0.0.0.0"]);
    assert.equal(runtime.origin, "http://127.0.0.1:4520");
  } finally {
    if (previousHost === undefined) Reflect.deleteProperty(process.env, "MARKARTLAND_HOST");
    else process.env.MARKARTLAND_HOST = previousHost;
  }
});

test("runtime host defaults to loopback when MARKARTLAND_HOST is unset", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
  mkdirSync(join(layout.webDir, "node_modules", "next", "dist", "bin"), { recursive: true });
  writeFileSync(layout.nextBin, "");
  const previousHost = process.env.MARKARTLAND_HOST;
  Reflect.deleteProperty(process.env, "MARKARTLAND_HOST");
  try {
    let spawnedArgs;
    await startRuntime(
      layout,
      { kind: "new", port: 4520, token: "t" },
      {
        spawnImpl: (_command, args) => {
          spawnedArgs = args;
          return { exitCode: null, stdout: { on() {} }, stderr: { on() {} } };
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ product: "markartland", version: PACKAGE_VERSION, token: "t" }),
            { status: 200 },
          ),
      },
    );
    assert.deepEqual(spawnedArgs.slice(2, 4), ["-H", "127.0.0.1"]);
  } finally {
    if (previousHost !== undefined) process.env.MARKARTLAND_HOST = previousHost;
  }
});

test("runtime host stops a persisted process by pid on non-Windows platforms", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const lockPath = join(root, "runtime-host.json");
  writeFileSync(lockPath, "lock");
  const signals = [];
  await stopRuntime({ kind: "owned", pid: 4567, lockPath }, "test", {
    platform: "linux",
    killImpl: (pid, signal) => signals.push([pid, signal]),
  });
  assert.deepEqual(signals, [[4567, "SIGTERM"]]);
  assert.equal(existsSync(lockPath), false);
});

test("runtime host keeps the lock when persisted process termination fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-host-"));
  const lockPath = join(root, "runtime-host.json");
  writeFileSync(lockPath, "lock");
  await assert.rejects(
    () =>
      stopRuntime({ kind: "owned", pid: 4567, lockPath }, "test", {
        platform: "linux",
        killImpl: () => {
          throw new Error("permission denied");
        },
      }),
    /permission denied/,
  );
  assert.equal(existsSync(lockPath), true);
});

test("missing Next resources release the owned startup lock without attempting installation", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-missing-"));
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: root } });
  const instance = await acquireRuntimeInstance(layout);
  assert.ok(existsSync(layout.lockPath));
  await assert.rejects(startRuntime(layout, instance), /resource missing/);
  assert.equal(existsSync(layout.lockPath), false);
});

test("closing a desktop that reused another service leaves that service and lock intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-reused-"));
  const lockPath = join(root, "runtime-host.json");
  writeFileSync(lockPath, "existing owner");
  await stopRuntime({ kind: "reused", pid: process.pid, lockPath });
  assert.equal(readFileSync(lockPath, "utf8"), "existing owner");
});

test("spawn ENOENT is reported and releases the reserved runtime lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-spawn-"));
  const layout = resolveRuntimeLayout({
    root,
    env: { MARKARTLAND_DATA_DIR: root, MARKARTLAND_RUNTIME_NODE: join(root, "missing-node.exe") },
  });
  mkdirSync(join(layout.webDir, "node_modules", "next", "dist", "bin"), { recursive: true });
  writeFileSync(layout.nextBin, "");
  const instance = await acquireRuntimeInstance(layout);
  await assert.rejects(
    startRuntime(layout, instance, { fetchImpl: async () => new Response("", { status: 503 }) }),
    /ENOENT/,
  );
  assert.equal(existsSync(layout.lockPath), false);
});
