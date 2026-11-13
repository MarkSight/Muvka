import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveVitestTempRoot, vitestTempEnv } from "./vitest-temp-root.mjs";

test("MUVKA_TEST_TEMP_ROOT takes precedence over the system temp directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "temp-root-test-"));
  try {
    const root = resolveVitestTempRoot({ MUVKA_TEST_TEMP_ROOT: parent });
    assert.equal(root, join(parent, "muvka-vitest"));
    assert.ok(existsSync(root));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("falls back to the system temp directory and exports TEMP / TMP / TMPDIR to the same root", () => {
  const env = vitestTempEnv({});
  assert.equal(env.TEMP, join(tmpdir(), "muvka-vitest"));
  assert.equal(env.TMP, env.TEMP);
  assert.equal(env.TMPDIR, env.TEMP);
});
