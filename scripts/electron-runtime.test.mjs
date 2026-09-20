import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ELECTRON_VERSION,
  electronLayout,
  prepareElectronOnce,
  requirePreparedElectron,
} from "./electron-runtime.mjs";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "electron-once-"));
  return electronLayout({ home, env: {}, platform: "win32", arch: "x64" });
}
const probe = () => ({ version: ELECTRON_VERSION, arch: "x64" });

test("first preparation installs once; repeat use and missing files never trigger a reinstall", async () => {
  const layout = fixture();
  let calls = 0;
  const runCommand = async () => {
    calls++;
    mkdirSync(layout.dist);
    writeFileSync(layout.executable, "fixture");
    const receipt = JSON.parse(readFileSync(layout.receipt, "utf8"));
    writeFileSync(layout.receipt, JSON.stringify({ ...receipt, status: "ready" }));
    return { status: 0 };
  };
  await prepareElectronOnce({ layout, probe, runCommand });
  await prepareElectronOnce({ layout, probe, runCommand });
  assert.equal(calls, 1);
  rmSync(layout.executable);
  await assert.rejects(
    prepareElectronOnce({ layout, probe, runCommand }),
    /reinstallation is disabled/,
  );
  assert.equal(calls, 1);
});

test("failed first installation keeps its receipt and cannot retry or silently reinstall", async () => {
  const layout = fixture();
  let calls = 0;
  const runCommand = async () => {
    calls++;
    return { status: null, timedOut: true };
  };
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /reinstall is disabled/);
  assert.ok(existsSync(layout.receipt));
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /incomplete/);
  assert.equal(calls, 1);
});

test("startup does not download; the receipt does not follow project directories or Data Root", () => {
  const layout = fixture();
  assert.throws(() => requirePreparedElectron({ layout, probe }), /startup never downloads/);
  const a = electronLayout({ home: "fixture-home", env: { MARKARTLAND_DATA_DIR: "project-a" } });
  const b = electronLayout({ home: "fixture-home", env: { MARKARTLAND_DATA_DIR: "project-b" } });
  assert.deepEqual(a, b);
});

test("permanent pin rejects mismatched identity even if the binary exists", () => {
  const layout = fixture();
  mkdirSync(layout.dist, { recursive: true });
  writeFileSync(layout.executable, "fixture");
  writeFileSync(
    layout.receipt,
    JSON.stringify({ version: ELECTRON_VERSION, arch: "x64", platform: "win32", status: "ready" }),
  );
  assert.throws(
    () => requirePreparedElectron({ layout, probe: () => ({ version: "0.0.0", arch: "x64" }) }),
    /mismatch/,
  );
});

test("concurrent preparation cannot start a second artifact download", async () => {
  const layout = fixture();
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const runCommand = async () => {
    calls++;
    await pending;
    return { status: 1 };
  };
  const first = prepareElectronOnce({ layout, probe, runCommand });
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /incomplete/);
  release();
  await assert.rejects(first, /reinstall is disabled/);
  assert.equal(calls, 1);
});
