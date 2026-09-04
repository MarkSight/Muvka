import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { assertInside, buildObfuscatedBoot, requiredPortablePaths } from "./package-portable.mjs";

test("portable path guard rejects paths outside the staging root", () => {
  const parent = resolve("release");
  assert.doesNotThrow(() => assertInside(parent, resolve(parent, "stage")));
  assert.throws(
    () => assertInside(parent, resolve(parent, "..", "source")),
    /Unsafe portable path/,
  );
  if (process.platform === "win32") {
    assert.throws(() => assertInside("C:\\release", "D:\\stage"), /Unsafe portable path/);
  }
});

test("portable manifest requires every runtime component that can fail after launch", () => {
  assert.deepEqual(requiredPortablePaths(), [
    "MarkArtLand.exe",
    "runtime/node.exe",
    "runtime/boot.cjs",
    "app/package.json",
    "app/scripts/runtime-host.mjs",
    "app/apps/web/.next/BUILD_ID",
    "app/apps/web/node_modules/next/dist/bin/next",
    "app/apps/web/node_modules/better-sqlite3/package.json",
  ]);
});

test("portable boot carries compressed code without readable policy source", () => {
  const boot = buildObfuscatedBoot("export const secretName = 'TRIAL_EXPIRED';");
  assert.match(boot, /gunzipSync/);
  assert.doesNotMatch(boot, /TRIAL_EXPIRED|secretName|2026-09-30/);
});
