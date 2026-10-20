/**
 * 固定版 Electron 运行时（`scripts/electron-runtime.mjs`）的安装边界守卫。
 *
 * 为什么用注入的假探针与假命令：真装一次 Electron 要联网下载，且按设计只允许装一次；
 * `prepareElectronOnce` / `requirePreparedElectron` 接受 `probe` 与 `runCommand` 注入，
 * 就能在不下载的前提下验证「只装一次、失败后不重试、启动不下载」。
 * 守护的契约：receipt 一旦写下永不删除；重装与升级永久禁用（重复调用报
 * `reinstallation is disabled`）；身份不匹配即报错，即使二进制文件存在；并发准备只有
 * 一个下载在跑；`layout` 只由 home 与平台决定，不跟随项目目录或 Data Root。
 * 来源：docs/fixlog/20260920-runtime-install-boundary.md。
 */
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

/** 临时 home 下的 win32/x64 布局：本机状态目录与真实平台无关，跑在哪个平台都一样。 */
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "electron-once-"));
  return electronLayout({ home, env: {}, platform: "win32", arch: "x64" });
}
/** 假探针：永远报告与固定版本一致的身份，不读真实二进制。 */
const probe = () => ({ version: ELECTRON_VERSION, arch: "x64" });

test("first preparation installs once; repeat use and missing files never trigger a reinstall", async () => {
  const layout = fixture();
  let calls = 0;
  // 假安装命令：建出 dist 与可执行文件，并把 receipt 置为 ready。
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

test("renames the legacy MarkArtLand state root so the pinned runtime is not lost", () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "electron-state-"));
  const legacyRoot = join(stateRoot, "MarkArtLand");
  mkdirSync(join(legacyRoot, "runtimes", "electron-44.4.3-win32-x64"), { recursive: true });
  writeFileSync(join(legacyRoot, "runtimes", "electron-install.json"), "{}");

  const layout = electronLayout({
    home: stateRoot,
    env: { LOCALAPPDATA: stateRoot },
    platform: "win32",
    arch: "x64",
  });

  assert.equal(layout.root, join(stateRoot, "Muvka", "runtimes"));
  assert.equal(existsSync(legacyRoot), false);
  assert.equal(existsSync(join(stateRoot, "Muvka", "runtimes", "electron-install.json")), true);
});

test("failed first installation keeps its receipt and cannot retry or silently reinstall", async () => {
  const layout = fixture();
  let calls = 0;
  const runCommand = async () => {
    calls++;
    return { status: null, timedOut: true }; // 安装超时：receipt 已写，但没标 ready
  };
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /reinstall is disabled/);
  assert.ok(existsSync(layout.receipt));
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /incomplete/);
  assert.equal(calls, 1);
});

test("startup does not download; the receipt does not follow project directories or Data Root", () => {
  const layout = fixture();
  assert.throws(() => requirePreparedElectron({ layout, probe }), /startup never downloads/);
  // Data Root 只影响数据目录，运行时布局必须与它无关。
  const a = electronLayout({ home: "fixture-home", env: { MUVKA_DATA_DIR: "project-a" } });
  const b = electronLayout({ home: "fixture-home", env: { MUVKA_DATA_DIR: "project-b" } });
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
    await pending; // 第一次安装卡在下载中
    return { status: 1 };
  };
  // 并发的第二次调用只能看到「已开始但没 ready」的 receipt，不得再起一次下载。
  const first = prepareElectronOnce({ layout, probe, runCommand });
  await assert.rejects(prepareElectronOnce({ layout, probe, runCommand }), /incomplete/);
  release();
  await assert.rejects(first, /reinstall is disabled/);
  assert.equal(calls, 1);
});
