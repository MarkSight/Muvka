/** regression: 根构建模式不能复用异模式缓存；docs/fixlog/2026-09-30-audit-build-env.md。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";

const requireRoot = createRequire(new URL("../package.json", import.meta.url));
const turbo = join(dirname(requireRoot.resolve("turbo/package.json")), "bin", "turbo");
function dry(env) {
  const result = spawnSync(
    process.execPath,
    [turbo, "run", "build", "--filter=@muvka/web", "--dry=json"],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
  assert.equal(result.status, 0, result.stderr);
  const task = JSON.parse(result.stdout).tasks.find((item) => item.taskId === "@muvka/web#build");
  assert.ok(task);
  return task;
}
test("regression: local/server 根构建透传部署模式且哈希不同（2026-09-30-audit-build-env）", () => {
  const local = dry({ MUVKA_DEPLOYMENT: "local" });
  const server = dry({ MUVKA_DEPLOYMENT: "server" });
  assert.notEqual(local.hash, server.hash);
  assert.ok(local.environmentVariables.specified.env.includes("MUVKA_DEPLOYMENT"));
  assert.ok(
    local.environmentVariables.configured.some((value) => value.startsWith("MUVKA_DEPLOYMENT=")),
  );
});
test("regression: edition 与输出目录进入根构建身份（2026-09-30-audit-build-env）", () => {
  const normal = dry({
    MUVKA_DEPLOYMENT: "server",
    NEXT_PUBLIC_MUVKA_EDITION: "",
    MUVKA_NEXT_DIST_DIR: ".next",
  });
  const trial = dry({
    MUVKA_DEPLOYMENT: "server",
    NEXT_PUBLIC_MUVKA_EDITION: "trial",
    MUVKA_NEXT_DIST_DIR: ".next",
  });
  const custom = dry({
    MUVKA_DEPLOYMENT: "server",
    NEXT_PUBLIC_MUVKA_EDITION: "",
    MUVKA_NEXT_DIST_DIR: ".next-audit",
  });
  assert.notEqual(normal.hash, trial.hash);
  assert.notEqual(normal.hash, custom.hash);
});
