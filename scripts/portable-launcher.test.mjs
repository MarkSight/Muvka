/**
 * 绿色版启动器（`scripts/portable-launcher.mjs`）与 `package-portable.mjs` 生成的 boot 的契约。
 *
 * 守护的契约：启动器可被直接 import 并导出 `runPortableLauncher`；包内 `runtime/boot.cjs`
 * 引用的 `app/scripts/portable-launcher.mjs` 与源码同名，且启动器里不再有任何期限、签名或
 * 状态文件逻辑（无限制的便携包）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { portableBootSource } from "./package-portable.mjs";
import { runPortableLauncher } from "./portable-launcher.mjs";

const scriptsRoot = dirname(fileURLToPath(import.meta.url));

test("portable launcher exports runPortableLauncher", () => {
  assert.equal(typeof runPortableLauncher, "function");
});

test("portable launcher keeps no expiry, signature or state-file logic", () => {
  const source = readFileSync(join(scriptsRoot, "portable-launcher.mjs"), "utf8");
  assert.doesNotMatch(source, /createHmac|maxSeenMs|\.json"/);
  assert.match(portableBootSource(), /portable-launcher\.mjs/);
});
