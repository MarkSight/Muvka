import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { resolveVitestTempRoot, vitestTempEnv } from "./vitest-temp-root.mjs";

test("CALLIOPE_TEMP_ROOT takes precedence over the RAM disk", () => {
  const base = existsSync("R:/") ? "/tmp/claude/MarkArtLand" : null;
  if (!base) return; // 本用例需要可写的内存盘作为临时父目录
  const parent = mkdtempSync(join(base, "temp-root-test-"));
  try {
    const root = resolveVitestTempRoot({ CALLIOPE_TEMP_ROOT: parent });
    assert.equal(root, join(parent, "muvka-vitest"));
    assert.ok(existsSync(root));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("falls back to the RAM disk and exports TEMP / TMP / TMPDIR to the same root", () => {
  if (!existsSync("R:/")) return;
  const env = vitestTempEnv({});
  assert.equal(env.TEMP, "/tmp/claude/MarkArtLand/vitest-tmp");
  assert.equal(env.TMP, env.TEMP);
  assert.equal(env.TMPDIR, env.TEMP);
});

test("never falls back to the system temp directory", () => {
  if (existsSync("R:/")) return; // 有内存盘时走不到这条分支
  assert.throws(() => resolveVitestTempRoot({}), /不回退到系统临时目录/);
});
