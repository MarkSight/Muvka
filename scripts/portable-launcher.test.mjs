/**
 * 绿色试用版启动器（`scripts/portable-launcher.mjs` 与 `trial-policy.mjs`）的试用状态守卫。
 *
 * 为什么用注入日期而不是等真实时间：试用判定按本机日期算，测试直接传日期对象覆盖首次写入、
 * 只前进不回退、签名与有效期三条分支，不依赖运行时刻。
 * 守护的契约：状态里的 `maxSeenMs` 只增不减、`signature` 是 64 位 hex；时间回拨超过 5 分钟报
 * `TRIAL_CLOCK_INVALID`，状态被改过报 `TRIAL_STATE_INVALID`，过了有效期报 `TRIAL_EXPIRED`；
 * 启动器被打包成 data URL 动态 import 后（产物形态）仍可导入并导出 `runPortableLauncher`。
 * fixture 日期取 2026-09 的试用窗口内，最后一个用例用 2026-10-01 触发过期。
 * 来源：docs/designs/2026-09-01-绿色试用版检查与封装.md。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PortableTrialError, assertPortableTrial } from "./portable-launcher.mjs";

const scriptsRoot = dirname(fileURLToPath(import.meta.url));

/** 每个用例一份空的 Data Root 临时目录。 */
function scratch() {
  return mkdtempSync(join(tmpdir(), "markartland-trial-"));
}

test("portable trial state is signed and advances monotonically", () => {
  const root = scratch();
  const first = new Date(2026, 8, 1, 12, 0, 0);
  const second = new Date(2026, 8, 2, 12, 0, 0);
  assert.doesNotThrow(() => assertPortableTrial(root, first));
  const before = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
  assert.doesNotThrow(() => assertPortableTrial(root, second));
  const after = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
  assert.ok(after.maxSeenMs > before.maxSeenMs);
  assert.match(after.signature, /^[a-f0-9]{64}$/);
});

test("portable trial rejects clock rollback, tampering and expiry", () => {
  const rollbackRoot = scratch();
  assertPortableTrial(rollbackRoot, new Date(2026, 8, 20, 12, 0, 0));
  assert.throws(
    () => assertPortableTrial(rollbackRoot, new Date(2026, 8, 20, 11, 54, 59)),
    (error) => error instanceof PortableTrialError && error.code === "TRIAL_CLOCK_INVALID",
  );

  const tamperedRoot = scratch();
  assertPortableTrial(tamperedRoot, new Date(2026, 8, 20, 12, 0, 0));
  const path = join(tamperedRoot, "trial-state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.maxSeenMs += 60_000;
  writeFileSync(path, JSON.stringify(state));
  assert.throws(
    () => assertPortableTrial(tamperedRoot, new Date(2026, 8, 20, 12, 1, 0)),
    (error) => error instanceof PortableTrialError && error.code === "TRIAL_STATE_INVALID",
  );

  assert.throws(
    () => assertPortableTrial(scratch(), new Date(2026, 9, 1, 0, 0, 0)),
    (error) => error instanceof PortableTrialError && error.code === "TRIAL_EXPIRED",
  );
});

test("portable launcher can be imported from an obfuscated data URL", async () => {
  // 复现打包形态：源码以 data URL import，解析不到同目录文件，所以要先把
  // `./trial-policy.mjs` 的引用换成同样内联成 data URL 的那份。
  const policySource = readFileSync(join(scriptsRoot, "trial-policy.mjs"), "utf8");
  const policyUrl = `data:text/javascript;base64,${Buffer.from(policySource).toString("base64")}`;
  const launcherSource = readFileSync(join(scriptsRoot, "portable-launcher.mjs"), "utf8").replace(
    '"./trial-policy.mjs"',
    `"${policyUrl}"`,
  );
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(launcherSource).toString("base64")}`
  );
  assert.equal(typeof module.runPortableLauncher, "function");
});
