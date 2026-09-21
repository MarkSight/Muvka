import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ELECTRON_UPDATES_ALLOWED, ELECTRON_VERSION } from "./electron-runtime.mjs";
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
    const start = launcher.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    const end = launcher.indexOf("\n}", start);
    const body = launcher.slice(start, end);
    assert.doesNotMatch(
      body,
      /prepareWorkspaceDependencies\(|prepareElectronOnce\(|installSqlitePrebuild\(|pnpmWithRegistryFallback\(|["']install["']|repairElectron|ensureElectron/,
      name,
    );
  }
  assert.doesNotMatch(launcher, /["']--force["']|quarantineIncompleteNodeModules/);
  assert.match(launcher, /COREPACK_ENABLE_NETWORK: "0"/);
  assert.doesNotMatch(launcher, /["']dlx["']|autoFixBiome|["']--write["']/);
});

test("production build metadata reads Git state from the repository root", () => {
  const build = read("scripts/next-build.mjs");
  assert.match(
    build,
    /const REPOSITORY_ROOT = resolve\(dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\."\)/,
  );
  assert.match(build, /captureRepositoryBuildState\(\{ repositoryRoot: REPOSITORY_ROOT \}\)/);
  assert.ok(build.indexOf("captureRepositoryBuildState") < build.indexOf('spawnSync("next"'));
});
