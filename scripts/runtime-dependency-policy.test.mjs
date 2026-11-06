/**
 * 运行时依赖与桌面启动边界的源码断言：Electron 固定版、启动不装依赖、构建元数据取自仓库根。
 *
 * 为什么用源码断言：守的多是「不许出现」的接线——启动路径若没人调用安装函数就算合规，
 * 用注入依赖真跑反而看不出来；这类约束扫描调用形态最省事。
 * 守护的契约：Electron 只有一个精确版本且没有 updater/builder/rebuild 依赖；启动只跑已准备的
 * 二进制，不碰 npm 的自下载入口；首次准备只归菜单 1，菜单 3 只启动；启动与源码更新不得
 * 安装或修复依赖；生产构建的 Git 元数据从仓库根采集。
 * 注意：断言的是 `scripts/muvka.mjs` 里的函数体切片，函数改名会让 `indexOf` 失效。
 * 来源：docs/designs/2026-09-20-runtime-install-boundary.md。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { ELECTRON_UPDATES_ALLOWED, ELECTRON_VERSION } from "./electron-runtime.mjs";
import { pnpmArgsWithInstallDefaults } from "./muvka.mjs";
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
  const launcher = read("scripts/muvka.mjs");
  assert.match(launcher, /const executable = requirePreparedElectron\(\)/);
  assert.match(launcher, /spawn\(executable,/);
  for (const path of [
    "scripts/muvka.mjs",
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
  const launcher = read("scripts/muvka.mjs");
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
  const launcher = read("scripts/muvka.mjs");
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

// ── 运行时依赖准入（能力升级三期 D-608）：清单是唯一事实，装了没登记、登记了没装都失败 ──
const allowlist = () => JSON.parse(read("scripts/runtime-dependency-allowlist.json"));
const WORKSPACES = [
  ".",
  "apps/web",
  "packages/agent",
  "packages/db",
  "packages/providers",
  "packages/shared",
  "packages/skills",
  "packages/tasks",
];
/** 内部工作区依赖不是第三方包，不查许可证。 */
const isInternal = (spec) => spec.startsWith("workspace:");

/** 只含内置 / 相对 / `@muvka/shared` 导入、且没有联网调用的模块源码检查；返回问题列表。 */
function checkModuleSource(source, extraPackages = []) {
  const problems = [];
  const specifiers = [
    ...source.matchAll(/(?:^|\n)\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']/g),
    ...source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g),
    ...source.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g),
    ...source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g),
  ].map((match) => match[1]);
  for (const specifier of specifiers) {
    const allowed =
      specifier.startsWith("node:") ||
      specifier.startsWith(".") ||
      specifier === "@muvka/shared" ||
      specifier.startsWith("@muvka/shared/") ||
      extraPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`));
    if (!allowed) problems.push(`import not allowed: ${specifier}`);
    if (/^node:(?:http|https|net|tls|dgram|child_process)$/.test(specifier)) {
      problems.push(`network module: ${specifier}`);
    }
  }
  for (const token of ["fetch(", "XMLHttpRequest", "WebSocket"]) {
    if (source.includes(token)) problems.push(`network call: ${token}`);
  }
  return problems;
}

/** 解析锁文件里带 os / cpu 约束的包名（不含版本）。 */
function nativeLockPackageNames(lockText) {
  const names = new Set();
  let current = null;
  for (const line of lockText.split("\n")) {
    const header = /^ {2}'?([^ ']+?)@[^@ ']*'?:$/.exec(line);
    if (header) {
      current = header[1];
      continue;
    }
    if (/^ {4}(?:os|cpu): /.test(line) && current) names.add(current);
    if (/^\S/.test(line)) current = null;
  }
  return [...names].sort();
}

test("dependency allowlist: every workspace's dependency set equals the registry", () => {
  const list = allowlist();
  assert.equal(list.version, 1);
  for (const workspace of WORKSPACES) {
    const manifest = JSON.parse(read(`${workspace === "." ? "" : `${workspace}/`}package.json`));
    const declared = Object.keys(manifest.dependencies ?? {}).sort();
    const registered = Object.keys(list.workspaces[workspace] ?? {}).sort();
    assert.deepEqual(declared, registered, workspace);
  }
});

test("dependency allowlist: licenses are permitted and match the installed manifests", () => {
  const list = allowlist();
  for (const [workspace, entries] of Object.entries(list.workspaces)) {
    const manifest = JSON.parse(read(`${workspace === "." ? "" : `${workspace}/`}package.json`));
    for (const [name, entry] of Object.entries(entries)) {
      assert.ok(entry.reason, `${workspace} ${name}: reason`);
      if (isInternal(manifest.dependencies[name])) continue;
      assert.ok(list.licenses.includes(entry.license), `${workspace} ${name}: ${entry.license}`);
      const installedPath = `${workspace === "." ? "" : `${workspace}/`}node_modules/${name}/package.json`;
      assert.ok(existsSync(installedPath), `${name} is not installed; run the install menu first`);
      assert.equal(JSON.parse(read(installedPath)).license, entry.license, `${workspace} ${name}`);
    }
  }
});

test("dependency allowlist: lock file adds no per-platform binaries and no forbidden packages", () => {
  const list = allowlist();
  const lock = read("pnpm-lock.yaml");
  const unexpected = nativeLockPackageNames(lock).filter(
    (name) => !list.nativeLockPackages.includes(name),
  );
  assert.deepEqual(unexpected, []);
  for (const name of list.forbiddenLockPackages) {
    // 排除设置本身会记在锁文件的 ignoredOptionalDependencies 里；这里只禁止它作为包条目被解析。
    assert.ok(!lock.includes(`${name}@`), `${name} must not be resolved in pnpm-lock.yaml`);
  }
});

test("dependency allowlist: allowBuilds equals the registry exactly", () => {
  const workspace = read("pnpm-workspace.yaml");
  const block = /allowBuilds:\n((?: {2}.+\n?)+)/.exec(workspace)?.[1] ?? "";
  const keys = [...block.matchAll(/^ {2}'?([^':\n]+)'?:/gm)].map((match) => match[1]).sort();
  assert.deepEqual(keys, [...allowlist().allowBuilds].sort());
});

test("dependency allowlist: registered modules exist and stay inside their import boundary", () => {
  const list = allowlist();
  const bounded = Object.entries(list.boundedDependencyModules ?? {});
  for (const path of list.zeroDependencyModules) {
    assert.ok(existsSync(path), `${path} is registered but missing`);
    assert.deepEqual(checkModuleSource(read(path)), [], path);
  }
  for (const [path, packages] of bounded) {
    assert.ok(existsSync(path), `${path} is registered but missing`);
    assert.deepEqual(checkModuleSource(read(path), packages), [], path);
  }
});

test("checkModuleSource rejects third-party imports, network modules and network calls", () => {
  assert.deepEqual(
    checkModuleSource(
      'import { a } from "node:zlib";\nimport b from "./b.js";\nimport { z } from "@muvka/shared";',
    ),
    [],
  );
  assert.deepEqual(
    checkModuleSource('import x from "pdfjs-dist/legacy/build/pdf.mjs";', ["pdfjs-dist"]),
    [],
  );
  assert.match(
    checkModuleSource('import x from "left-pad";').join("\n"),
    /import not allowed: left-pad/,
  );
  assert.match(checkModuleSource('import http from "node:https";').join("\n"), /network module/);
  assert.match(checkModuleSource("await fetch(url);").join("\n"), /network call: fetch\(/);
  assert.match(checkModuleSource('const s = new WebSocket("x");').join("\n"), /WebSocket/);
});

test("nativeLockPackageNames reads os/cpu-constrained entries only", () => {
  const lock = [
    "packages:",
    "",
    "  '@scope/native-linux@1.0.0':",
    "    resolution: {integrity: x}",
    "    cpu: [x64]",
    "    os: [linux]",
    "",
    "  plain@2.0.0:",
    "    resolution: {integrity: y}",
    "",
  ].join("\n");
  assert.deepEqual(nativeLockPackageNames(lock), ["@scope/native-linux"]);
});
