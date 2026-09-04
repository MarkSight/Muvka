import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PortableTrialError, assertPortableTrial } from "./portable-launcher.mjs";

const scriptsRoot = dirname(fileURLToPath(import.meta.url));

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
