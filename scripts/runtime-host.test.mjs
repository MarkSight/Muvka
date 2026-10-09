/**
 * 运行时宿主（`scripts/runtime-host.mjs`）的守卫：布局优先级、导航判定、实例复用与锁生命周期。
 *
 * 为什么这样断言：Data Root 优先级与导航判定是纯函数，直接给参数即可；实例复用、启动等待与
 * 停进程要避开真进程与真网络，所以注入 `fetchImpl`/`spawnImpl`/`killImpl` 并手写 lock 文件，
 * 只留判定逻辑。
 * 守护的契约：`MARKARTLAND_DATA_DIR` 覆盖 bootstrap 配置里的 dataRoot；只有 origin 完全一致
 * 才留在应用内，`file:` 与非法 URL 一律拒绝；复用只认能自证产品身份的锁；启动挑动态回环端口
 * 且不打扰别的监听者；`MARKARTLAND_HOST` 设了才对外绑定，健康检查与浏览器 origin 始终是
 * 127.0.0.1；停进程失败保留锁；以 `reused` 关窗口不碰别人的锁；导入本模块不注册全局崩溃处理器。
 * 版本从根 `package.json` 读（不写死的理由见回归来源），用于伪装健康响应。
 * 回归来源：docs/fixlog/20260812-runtime-host-test-version-drift.md。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireRuntimeInstance,
  decideNavigation,
  findReusableRuntime,
  findServingRuntimeLock,
  releaseRuntimeReservation,
  resolveRuntimeLayout,
  startRuntime,
  stopRuntime,
} from "./runtime-host.mjs";

/** 根清单里的版本号；bump 后 fixture 跟着走，避免硬编码导致复用判定误报。 */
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

// 回归来源：docs/fixlog/2026-10-09-build-overwrites-serving-next.md——构建路径需要只读的
// 「有实例在服务吗」判定；比 findReusableRuntime 宽松：不探身份、不清理死锁、不抛错。
test("serving lock check returns the lock only while its pid is alive", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-serving-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  const layout = resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
  assert.equal(findServingRuntimeLock(layout), null);
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 4520, token: "trusted" }),
  );
  assert.deepEqual(findServingRuntimeLock(layout), {
    product: "markartland",
    pid: process.pid,
    port: 4520,
    token: "trusted",
  });
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: 3999999, port: 4520, token: "trusted" }),
  );
  assert.equal(findServingRuntimeLock(layout), null);
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "other", pid: process.pid, port: 4520, token: "trusted" }),
  );
  assert.equal(findServingRuntimeLock(layout), null);
  writeFileSync(layout.lockPath, "corrupted");
  assert.equal(findServingRuntimeLock(layout), null);
});

// 2026-09-24：二次打开是幂等的，以下用例共用这套布局。
function reuseLayout(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot);
  return resolveRuntimeLayout({ root, env: { MARKARTLAND_DATA_DIR: dataRoot } });
}

/** 造健康响应工厂；版本或 token 给别的值即可测「不复用」与「旧版本标 stale」。 */
const healthy =
  (version = PACKAGE_VERSION, token = "trusted") =>
  async () =>
    new Response(JSON.stringify({ product: "markartland", version, token }), { status: 200 });

test("regression: a second launch waits for a starting first launch, then reuses it（2026-09-24）", async () => {
  const layout = reuseLayout("runtime-wait-");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 0, token: "starting" }),
  );
  let waited = 0;
  let announced = 0;
  const instance = await acquireRuntimeInstance(layout, {
    fetchImpl: healthy(),
    onWait: () => {
      announced += 1;
    },
    sleep: async () => {
      waited += 1;
      if (waited === 2) {
        // 第一次启动这时才健康，并写下自己持有的锁。
        writeFileSync(
          layout.lockPath,
          JSON.stringify({
            product: "markartland",
            pid: process.pid,
            port: 4600,
            token: "trusted",
          }),
        );
      }
    },
  });
  assert.equal(instance.kind, "reused");
  assert.equal(instance.port, 4600);
  assert.equal(announced, 1);
});

test("an older running version is reused and flagged stale instead of failing", async () => {
  const layout = reuseLayout("runtime-stale-");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 4567, token: "trusted" }),
  );
  const instance = await findReusableRuntime(layout, { fetchImpl: healthy("0.0.1") });
  assert.equal(instance.kind, "reused");
  assert.equal(instance.stale, true);
});

test("a slow first health answer is retried before reuse is refused", async () => {
  const layout = reuseLayout("runtime-retry-");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 4567, token: "trusted" }),
  );
  let calls = 0;
  const instance = await findReusableRuntime(layout, {
    sleep: async () => {},
    fetchImpl: async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      return healthy()(...args);
    },
  });
  assert.equal(instance.kind, "reused");
  assert.equal(calls, 2);
});

test("a lock left by a dead process is cleared and a new instance is reserved", async () => {
  const layout = reuseLayout("runtime-dead-");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: 2147483646, port: 4567, token: "trusted" }),
  );
  assert.equal(await findReusableRuntime(layout), null);
  assert.equal(existsSync(layout.lockPath), false);
  const instance = await acquireRuntimeInstance(layout);
  assert.equal(instance.kind, "new");
  releaseRuntimeReservation(layout, instance);
  assert.equal(existsSync(layout.lockPath), false);
});

test("a startup that never finishes ends the wait with a clear message", async () => {
  const layout = reuseLayout("runtime-timeout-");
  writeFileSync(
    layout.lockPath,
    JSON.stringify({ product: "markartland", pid: process.pid, port: 0, token: "starting" }),
  );
  let clock = 0;
  await assert.rejects(
    findReusableRuntime(layout, {
      waitMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    /still starting/,
  );
});
