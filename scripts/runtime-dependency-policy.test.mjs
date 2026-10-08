/**
 * 运行时依赖与桌面启动边界的源码断言：Electron 固定版、启动不装依赖、构建元数据取自仓库根。
 *
 * 为什么用源码断言：守的多是「不许出现」的接线——启动路径若没人调用安装函数就算合规，
 * 用注入依赖真跑反而看不出来；这类约束扫描调用形态最省事。
 * 守护的契约：Electron 只有一个精确版本且没有 updater/builder/rebuild 依赖；启动只跑已准备的
 * 二进制，不碰 npm 的自下载入口；首次准备只归菜单 1，菜单 3 只启动；启动与源码更新不得
 * 安装或修复依赖；生产构建的 Git 元数据从仓库根采集。
 * 注意：断言的是 `scripts/markartland.mjs` 里的函数体切片，函数改名会让 `indexOf` 失效。
 * 来源：docs/designs/2026-09-20-runtime-install-boundary.md。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ELECTRON_UPDATES_ALLOWED, ELECTRON_VERSION } from "./electron-runtime.mjs";
import { pnpmArgsWithInstallDefaults } from "./markartland.mjs";
const read = (path) => readFileSync(path, "utf8");

test("Electron has one immutable exact pin and no updater/rebuild dependencies", () => {
  assert.equal(ELECTRON_VERSION, "44.4.3");
  assert.equal(ELECTRON_UPDATES_ALLOWED, false);
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.devDependencies.electron, ELECTRON_VERSION);
  const lock = read("pnpm-lock.yaml");
  const versions = [...lock.matchAll(/^ {2}electron@([^:]+):/gm)].map((match) => match[1]);
  assert.ok(versions.length > 0);
  assert.deepEqual([...new Set(versions)], [ELECTRON_VERSION]);
  assert.doesNotMatch(lock, /electron-(?:updater|builder|forge)@|@electron\/rebuild@/);
  assert.match(read(".npmrc"), /^ignore-scripts=true$/m);
});

test("desktop launches the prepared binary, never Electron npm's self-downloading entry", () => {
  const launcher = read("scripts/markartland.mjs");
  assert.match(launcher, /const executable = requirePreparedElectron\(\)/);
  assert.match(launcher, /spawn\(executable,/);
  for (const path of [
    "scripts/markartland.mjs",
    "scripts/desktop-runtime.mjs",
    "scripts/runtime-host.mjs",
  ]) {
    assert.doesNotMatch(
      read(path),
      /require\(["']electron["']\)|electron\/cli|electron\/install|@electron\/get|autoUpdater/,
    );
  }
  const worker = read("scripts/prepare-electron-artifact.mjs");
  assert.match(worker, /receipt\.status !== "preparing"/);
  assert.match(worker, /receipt\}\.attempt/);
  assert.match(worker, /flag: "wx"/);
  assert.match(worker, /checksums,/);
});

test("option 1 owns the only first-time desktop preparation; option 3 remains launch-only", () => {
  const launcher = read("scripts/markartland.mjs");
  // 按函数名切出函数体再断言：这是源码切片，函数改名会让 indexOf 返回 -1（切片为空）。
  const installStart = launcher.indexOf("async function installWorkspace(");
  const installEnd = launcher.indexOf("\n}", installStart);
  const installBody = launcher.slice(installStart, installEnd);
  assert.match(installBody, /await prepareElectronOnce\(\)/);

  const desktopStart = launcher.indexOf("async function startDesktop(");
  const desktopEnd = launcher.indexOf("\n}", desktopStart);
  const desktopBody = launcher.slice(desktopStart, desktopEnd);
  assert.match(desktopBody, /requirePreparedElectron\(\)/);
  assert.doesNotMatch(desktopBody, /prepareElectronOnce\(/);
  assert.doesNotMatch(desktopBody, /windowsHide:\s*true/);

  const desktopHost = read("scripts/desktop-main.mjs");
  assert.match(desktopHost, /window\.once\("ready-to-show"/);
  assert.match(desktopHost, /await window\.loadURL\(origin\);\s*if \(!smokePath\) focus\(\);/);
  assert.match(desktopHost, /autoHideMenuBar:\s*true/);
  assert.match(desktopHost, /window\.setMenu\(null\)/);
  assert.match(desktopHost, /Menu\.setApplicationMenu\(null\)/);
  assert.doesNotMatch(desktopHost, /Menu\.buildFromTemplate/);
});

test("startup and source updates cannot repair or install dependencies", () => {
  const launcher = read("scripts/markartland.mjs");
  for (const name of [
    "startWeb",
    "startDesktop",
    "launchRuntime",
    "ensureDependencies",
    "ensureRuntimeWebBuild",
    "pullLatestMain",
  ]) {
    // `start >= 0` 兜住切片失效：函数被改名时这里先失败，而不是在空切片上静默通过。
    const start = launcher.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    const end = launcher.indexOf("\n}", start);
    const body = launcher.slice(start, end);
    assert.doesNotMatch(
      body,
      /prepareWorkspaceDependencies\(|prepareElectronOnce\(|installSqlitePrebuild\(|pnpmWithRegistryFallback\(|["']install["']|["']--force["']|repairElectron|ensureElectron/,
      name,
    );
  }
  assert.doesNotMatch(launcher, /quarantineIncompleteNodeModules/);
  // 强制重建 Turbo 缓存只允许存在于显式发布校验中；不得混入依赖安装或启动链。
  const validationStart = launcher.indexOf("function validateWorkspace(");
  assert.ok(validationStart >= 0);
  const validationEnd = launcher.indexOf("\n}", validationStart) + 2;
  const validation = launcher.slice(validationStart, validationEnd);
  assert.match(validation, /forceBuild \? \["build", "--force"\] : \["build"\]/);
  assert.doesNotMatch(
    launcher.slice(0, validationStart) + launcher.slice(validationEnd),
    /["']--force["']/,
  );
  assert.match(launcher, /COREPACK_ENABLE_NETWORK: "0"/);
  assert.doesNotMatch(launcher, /["']dlx["']|autoFixBiome|["']--write["']/);
});

// 复盘：docs/fixlog/2026-09-30-audit-auth-release-version.md
test("regression: 发布强制重建不放开安装force与解锁参数（2026-09-30）", () => {
  assert.deepEqual(pnpmArgsWithInstallDefaults(["build", "--force"]), ["build", "--force"]);
  for (const arg of ["--force", "--force=true", "--no-frozen-lockfile", "--ignore-scripts=false"]) {
    assert.throws(() => pnpmArgsWithInstallDefaults(["install", arg]), /force repair|unlocked/);
  }
  const install = pnpmArgsWithInstallDefaults(["install"]);
  for (const arg of ["--frozen-lockfile", "--ignore-scripts", "--offline"]) {
    assert.ok(install.includes(arg));
  }
  assert.ok(!install.includes("--force"));
});

test("production build metadata reads Git state from the repository root", () => {
  const build = read("scripts/next-build.mjs");
  assert.match(
    build,
    /const REPOSITORY_ROOT = resolve\(dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\."\)/,
  );
  assert.match(build, /captureRepositoryBuildState\(\{ repositoryRoot: REPOSITORY_ROOT \}\)/);
  const captureIndex = build.indexOf("const BUILD_GIT_STATE = captureRepositoryBuildState");
  const spawnIndex = build.indexOf("const result = spawnSync(process.execPath");
  assert.ok(captureIndex >= 0 && spawnIndex >= 0 && captureIndex < spawnIndex);
});
