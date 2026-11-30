/**
 * 一键启动器（`scripts/muvka.mjs`）与相关脚本的根级守卫。
 *
 * 为什么大量注入替身：这些函数要么调 pnpm/gh/git（真跑要联网、装依赖、改仓库），要么按平台分叉。
 * 测试注入 `commandWorks`/`runCommand`/`spawnImpl`/`gitCommand` 等，只断言命令形状与调用次序；
 * 少数需要真实文件语义的（构建新鲜度、行尾归一、暂存守卫）才建临时目录或临时 git 仓库。
 * 守护的契约（按组）：
 *   1. 入口与帮助命令：`node scripts/muvka.mjs --help` 必须退出 0；
 *   2. pnpm/gh 解析：Windows 走 `cmd.exe /d /s /c`，macOS/Linux 直接执行，找不到时明确报错
 *      并提示 Corepack 或 `MUVKA_GH_PATH`；启动构建必须先编译 Web 的 workspace 依赖；
 *   3. 安装口径：`--frozen-lockfile --ignore-scripts --offline`，禁止 `--force` 与
 *      `--no-frozen-lockfile`；registry 只在网络类失败时切换，且不清空既有 node_modules；
 *   4. 生产构建复用：HEAD、工作区状态与构建标记三者一致才复用，便携无 Git 的场景按源码 mtime 判，
 *      且 docs/release/.tmp/.workbuddy-ai 这类不参与构建的目录不计入构建输入；
 *   5. 运行实例：先确认构建，再申请实例；二次打开复用已运行服务，不重建不报错；
 *   6. 提交与合并：版本提升提交随 PR 走、可识别可回退，合并后清理远端分支。
 * 完整流程与命令列表见 docs/DEVELOPMENT.md（本文件不重复叙述）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  commitPatchVersionBump,
  dropOwnVersionBumpCommit,
  ensureMaintainerAccess,
  ensureRuntimeWebBuild,
  hasCurrentRuntimeWebBuild,
  hasRuntimeWebBuild,
  hasVersionBumpAhead,
  installShellExitCleanup,
  installSqlitePrebuild,
  isRegistryNetworkFailure,
  launchRuntime,
  launcherPrTitle,
  maintainerAccessProblem,
  pnpmArgsWithInstallDefaults,
  pnpmSpawnOptions,
  pnpmWithRegistryFallback,
  prepareWorkspaceDependencies,
  pushPrAndMerge,
  registryEnv,
  releaseVersion,
  resolveGhCommand,
  resolvePnpmCommand,
  runMenuAction,
  runtimeWebBuildArgs,
  sqlitePrebuildCommand,
  stageWorkspaceChanges,
  terminateProcessTree,
  withSkipCi,
} from "./muvka.mjs";
import { openSystemBrowser } from "./muvka.mjs";
import { normalizeTrackedTextFileLineEndings } from "./repository-policy.mjs";

function releaseFixture(t) {
  const rootDir = mkdtempSync(join(tmpdir(), "mal-release-version-"));
  t.after(() => {
    assert.ok(!relative(resolve(tmpdir()), resolve(rootDir)).startsWith(".."));
    rmSync(rootDir, { recursive: true, force: true });
  });
  const packageFiles = [
    "package.json",
    "apps/web/package.json",
    "apps/secondary/package.json",
    "packages/shared/package.json",
    "packages/db/package.json",
    "packages/providers/package.json",
  ];
  for (const file of packageFiles) {
    mkdirSync(dirname(join(rootDir, file)), { recursive: true });
    writeFileSync(join(rootDir, file), JSON.stringify({ name: file, version: "0.2.74" }));
  }
  const buildDir = join(rootDir, "apps", "web", ".next");
  const writeBuild = (
    metadata = {
      version: 1,
      builtAt: "2026-09-30T00:00:00.000Z",
      gitHead: "release-sha",
      workingTree: "clean",
    },
  ) => {
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(join(buildDir, "BUILD_ID"), "build-id");
    writeFileSync(join(buildDir, "muvka-build.json"), JSON.stringify(metadata));
  };
  const calls = [];
  const logs = [];
  const options = {
    rootDir,
    ensureTools: () => calls.push("tools"),
    ensureAccess: () => calls.push("access"),
    hasChanges: () => false,
    gitCommand: (args) => calls.push(args),
    captureCommand: () => "release-sha",
    alignMain: () => calls.push("align"),
    getRemoteMain: () => "release-sha",
    validate: async (options) => {
      assert.deepEqual(options, { forceBuild: true });
      calls.push("validate");
      writeBuild();
    },
    log: (message) => logs.push(message),
  };
  return { rootDir, packageFiles, calls, logs, options, writeBuild };
}

test("regression: 发布CLI标签严格校验vSemVer并在任何tag/push前拒绝非法输入（2026-09-30）", async (t) => {
  for (const tag of [
    "--delete",
    "0.2.74",
    "v00.2.74",
    "v0.02.74",
    "v0.2.074",
    "v0.2.74-01",
    "v0.2.74-beta..1",
    "v0.2.74+build..1",
    "v0.2.74 ",
  ]) {
    const value = releaseFixture(t);
    await assert.rejects(
      () => releaseVersion(tag, value.options),
      /Release tag must be strict vSemVer/,
    );
    assert.ok(
      !value.calls.some((call) => Array.isArray(call) && ["tag", "push"].includes(call[0])),
    );
  }
});

test("regression: 标签与任一root/apps/packages版本不一致都禁止发布（2026-09-30）", async (t) => {
  for (const file of [
    null,
    "package.json",
    "apps/web/package.json",
    "apps/secondary/package.json",
    "packages/shared/package.json",
    "packages/db/package.json",
    "packages/providers/package.json",
  ]) {
    const value = releaseFixture(t);
    if (file) writeFileSync(join(value.rootDir, file), JSON.stringify({ version: "0.2.75" }));
    await assert.rejects(
      () => releaseVersion(file ? "v0.2.74" : "v0.2.75", value.options),
      /Release version mismatch/,
    );
    assert.ok(!value.calls.includes("validate"));
    assert.ok(
      !value.calls.some((call) => Array.isArray(call) && ["tag", "push"].includes(call[0])),
    );
  }
});

test("regression: 构建元数据不是当前干净main时不创建或推送发布标签（2026-09-30）", async (t) => {
  for (const metadata of [
    null,
    { version: 1, gitHead: "old-sha", workingTree: "clean" },
    { version: 1, gitHead: "release-sha", workingTree: "dirty" },
    { version: 2, gitHead: "release-sha", workingTree: "clean" },
  ]) {
    const value = releaseFixture(t);
    value.options.validate = async () => {
      value.calls.push("validate");
      if (metadata) value.writeBuild(metadata);
    };
    await assert.rejects(() => releaseVersion("v0.2.74", value.options), /Release build metadata/);
    assert.ok(
      !value.calls.some((call) => Array.isArray(call) && ["tag", "push"].includes(call[0])),
    );
  }
});

test("发布只验证一致版本并推送指定main标签，不改MINOR或承诺不存在CI", async (t) => {
  const value = releaseFixture(t);
  await releaseVersion("v0.2.74", value.options);
  assert.ok(value.calls.includes("validate"));
  assert.deepEqual(value.calls.filter(Array.isArray).slice(-2), [
    ["tag", "-a", "v0.2.74", "release-sha", "-m", "Release v0.2.74"],
    ["push", "origin", "v0.2.74"],
  ]);
  assert.match(value.logs[0], /Pushed v0\.2\.74.*Local validation passed/);
  assert.doesNotMatch(value.logs.join("\n"), /CI\/CD will run/);
  for (const file of value.packageFiles)
    assert.equal(JSON.parse(await readFile(join(value.rootDir, file), "utf8")).version, "0.2.74");
});

test("严格SemVer保留合法预发布及build标识，完整版本仍须一致", async (t) => {
  for (const version of ["0.2.74-beta.1", "0.2.74-0.alpha01+build.001", "0.2.74+build.001"]) {
    const value = releaseFixture(t);
    for (const file of value.packageFiles)
      writeFileSync(join(value.rootDir, file), JSON.stringify({ version }));
    await releaseVersion(`v${version}`, value.options);
    assert.deepEqual(value.calls.filter(Array.isArray).at(-1), ["push", "origin", `v${version}`]);
  }
});

test("发布保留脏工作区、main不一致和validation失败的阻断", async (t) => {
  for (const failure of ["dirty", "main", "validate", "after_validate"]) {
    const value = releaseFixture(t);
    if (failure === "dirty") value.options.hasChanges = () => true;
    if (failure === "main") value.options.getRemoteMain = () => "other-sha";
    if (failure === "validate")
      value.options.validate = () => {
        throw new Error("validation_failed");
      };
    if (failure === "after_validate") {
      value.options.hasChanges = () => value.calls.includes("validate");
    }
    await assert.rejects(
      () => releaseVersion("v0.2.74", value.options),
      /clean working tree|not equal|validation_failed/,
    );
    assert.ok(
      !value.calls.some((call) => Array.isArray(call) && ["tag", "push"].includes(call[0])),
    );
  }
});

test("maintainerAccessProblem: fork、只读权限与读不到权限一律拒绝，写权限放行", () => {
  assert.match(maintainerAccessProblem({ viewerPermission: "ADMIN", isFork: true }), /fork/i);
  for (const viewerPermission of ["READ", "TRIAGE", "", undefined, "NONE"]) {
    assert.equal(typeof maintainerAccessProblem({ viewerPermission, isFork: false }), "string");
  }
  for (const viewerPermission of ["WRITE", "MAINTAIN", "ADMIN"]) {
    assert.equal(maintainerAccessProblem({ viewerPermission, isFork: false }), null);
  }
  assert.equal(typeof maintainerAccessProblem(null), "string");
  assert.equal(typeof maintainerAccessProblem(undefined), "string");
});

test("ensureMaintainerAccess: gh 失败、非法 JSON、fork 都抛错并给出贡献者指引；有权限不抛", () => {
  const hint =
    /This command is for maintainers\. Contributors: push a branch to your fork and open a pull request — see CONTRIBUTING\.md\./;
  const calls = [];
  const fake = (result) => (args, options) => {
    calls.push({ args, options });
    return result;
  };
  assert.throws(() => ensureMaintainerAccess(fake({ status: 1, stdout: "" })), hint);
  assert.throws(() => ensureMaintainerAccess(fake({ status: 0, stdout: "not json" })), hint);
  assert.throws(
    () =>
      ensureMaintainerAccess(
        fake({ status: 0, stdout: JSON.stringify({ viewerPermission: "WRITE", isFork: true }) }),
      ),
    hint,
  );
  assert.throws(
    () =>
      ensureMaintainerAccess(
        fake({ status: 0, stdout: JSON.stringify({ viewerPermission: "READ", isFork: false }) }),
      ),
    hint,
  );
  assert.doesNotThrow(() =>
    ensureMaintainerAccess(
      fake({ status: 0, stdout: JSON.stringify({ viewerPermission: "MAINTAIN", isFork: false }) }),
    ),
  );
  assert.deepEqual(calls[0].args, ["repo", "view", "--json", "viewerPermission,isFork"]);
  assert.deepEqual(calls[0].options, { capture: true, allowFailure: true });
});

test("regression: 非维护者运行 release 在任何 git 副作用之前被拒绝", async (t) => {
  const value = releaseFixture(t);
  value.options.ensureAccess = () => {
    throw new Error("maintainers only");
  };
  await assert.rejects(() => releaseVersion("v0.2.74", value.options), /maintainers only/);
  assert.ok(!value.calls.some(Array.isArray));
  assert.ok(!value.calls.includes("align"));
  assert.ok(!value.calls.includes("validate"));
});

test("regression: 一键入口无效导入不再阻断帮助命令（2026-09-23）", () => {
  const script = fileURLToPath(new URL("./muvka.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: node scripts\/muvka\.mjs/m);
});

test("uses pnpm.cmd on Windows when only the command shim is available", () => {
  const result = resolvePnpmCommand(["test"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    commandWorks: (command, args, options) =>
      command === "C:\\Windows\\System32\\cmd.exe" &&
      args.join(" ") === "/d /s /c pnpm --version" &&
      options.shell === false,
  });

  assert.deepEqual(result, [
    "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", "pnpm", "test"],
    { shell: false },
  ]);
});

test("uses corepack.cmd on Windows when pnpm is missing", () => {
  const result = resolvePnpmCommand(["install"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    commandWorks: (command, args, options) =>
      command === "C:\\Windows\\System32\\cmd.exe" &&
      args.join(" ") === "/d /s /c corepack pnpm --version" &&
      options.shell === false,
  });

  assert.deepEqual(result, [
    "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", "corepack", "pnpm", "install"],
    { shell: false },
  ]);
});

test("regression: 启动构建优先使用项目固定的 Corepack pnpm（2026-09-12）", () => {
  const result = resolvePnpmCommand(["--filter", "@muvka/web", "build"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    commandWorks: (command, args, options) =>
      command === "C:\\Windows\\System32\\cmd.exe" &&
      options.shell === false &&
      (args.join(" ") === "/d /s /c corepack pnpm --version" ||
        args.join(" ") === "/d /s /c pnpm --version"),
  });

  assert.deepEqual(result, [
    "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", "corepack", "pnpm", "--filter", "@muvka/web", "build"],
    { shell: false },
  ]);
});

test("regression: Corepack pnpm 保留启动构建参数（2026-09-12）", () => {
  const result = resolvePnpmCommand(["--filter", "@muvka/web", "build"], {
    platform: "linux",
    commandWorks: (command, args) => command === "corepack" && args.join(" ") === "pnpm --version",
  });

  assert.deepEqual(result, [
    "corepack",
    ["pnpm", "--filter", "@muvka/web", "build"],
    { shell: false },
  ]);
});

test("regression: 启动器准备依赖后 Web 构建参数只覆盖 Web（2026-09-12）", () => {
  assert.deepEqual(runtimeWebBuildArgs(), ["--filter", "@muvka/web", "build"]);
});

test("regression: 启动重建先缓存 workspace 依赖再独立构建 Web（2026-10-07）", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-cached-startup-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const calls = [];
  ensureRuntimeWebBuild({ rootDir, runBuild: (args) => calls.push(args) });
  assert.deepEqual(calls, [
    ["exec", "turbo", "run", "build", "--filter=@muvka/web...", "--filter=!@muvka/web"],
    ["--filter", "@muvka/web", "build"],
  ]);
});

test("启动依赖构建失败时不继续构建 Web", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-failed-startup-build-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const calls = [];
  assert.throws(
    () =>
      ensureRuntimeWebBuild({
        rootDir,
        runBuild: (args) => {
          calls.push(args);
          throw new Error("dependency build failed");
        },
      }),
    /dependency build failed/,
  );
  assert.deepEqual(calls, [
    ["exec", "turbo", "run", "build", "--filter=@muvka/web...", "--filter=!@muvka/web"],
  ]);
});

test("regression: pnpm 缺失时明确失败（2026-09-12）", () => {
  assert.throws(
    () =>
      resolvePnpmCommand(["build"], {
        platform: "linux",
        commandWorks: () => false,
      }),
    /pnpm is required.*Corepack/,
  );
});

test("keeps direct process execution on macOS and Linux", () => {
  const result = resolvePnpmCommand(["test"], {
    platform: "darwin",
    commandWorks: (command, args, options) =>
      command === "pnpm" && args[0] === "--version" && options.shell === false,
  });

  assert.deepEqual(result, ["pnpm", ["test"], { shell: false }]);
});

test("regression: Windows 一键提交直接找到 PATH 中的 gh（2026-09-07）", () => {
  const result = resolveGhCommand(["auth", "status"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    commandWorks: (command, args, options) =>
      command === "gh" && args.join(" ") === "--version" && options.shell === false,
  });

  assert.deepEqual(result, ["gh", ["auth", "status"], { shell: false }]);
});

test("regression: Windows 一键提交兼容 gh 命令 shim（2026-09-07）", () => {
  const result = resolveGhCommand(["pr", "view"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    commandWorks: (command, args, options) =>
      command === "C:\\Windows\\System32\\cmd.exe" &&
      args.join(" ") === "/d /s /c gh --version" &&
      options.shell === false,
  });

  assert.deepEqual(result, [
    "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", "gh", "pr", "view"],
    { shell: false },
  ]);
});

test("regression: Windows 一键提交使用标准目录或显式 gh 路径（2026-09-07）", () => {
  const standardPath = resolveGhCommand(["version"], {
    platform: "win32",
    env: {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      ProgramFiles: "C:\\Program Files",
    },
    commandWorks: (command) => command === "C:\\Program Files\\GitHub CLI\\gh.exe",
  });
  assert.deepEqual(standardPath, [
    "C:\\Program Files\\GitHub CLI\\gh.exe",
    ["version"],
    { shell: false },
  ]);

  const explicitPath = resolveGhCommand(["version"], {
    platform: "win32",
    env: {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      MUVKA_GH_PATH: "D:\\tools\\gh.exe",
    },
    commandWorks: (command) => command === "D:\\tools\\gh.exe",
  });
  assert.deepEqual(explicitPath, ["D:\\tools\\gh.exe", ["version"], { shell: false }]);
});

test("regression: Windows 一键提交在缺少 gh 时明确失败（2026-09-07）", () => {
  assert.throws(
    () =>
      resolveGhCommand(["auth", "status"], {
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        commandWorks: () => false,
      }),
    /GitHub CLI \(gh\) is required.*MUVKA_GH_PATH/,
  );
});

test("保留非 Windows 直接执行 gh 的提交环境", () => {
  const result = resolveGhCommand(["auth", "status"], {
    platform: "darwin",
    commandWorks: (command, args, options) =>
      command === "gh" && args.join(" ") === "--version" && options.shell === false,
  });

  assert.deepEqual(result, ["gh", ["auth", "status"], { shell: false }]);
});

test("opens the browser with the native platform handoff", () => {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return {};
  };
  openSystemBrowser("http://127.0.0.1:4520", { platform: "win32", spawnImpl });
  assert.deepEqual(calls[0], {
    command: "cmd",
    args: ["/d", "/s", "/c", "start", "", "http://127.0.0.1:4520"],
    options: { detached: true, stdio: "ignore", windowsHide: true },
  });
});

test("uses the configured npm mirror for dependency install fallback", () => {
  const env = registryEnv(
    {
      name: "mirror",
      registry: "https://registry.example.test/",
    },
    { NODE_ENV: "test" },
  );

  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.npm_config_registry, "https://registry.example.test/");
  assert.equal(
    env.npm_config_better_sqlite3_binary_host_mirror,
    "https://npmmirror.com/mirrors/better-sqlite3",
  );
});

test("installation is frozen, offline and skips dependency lifecycle scripts", () => {
  const args = pnpmArgsWithInstallDefaults(["install"]);
  for (const flag of ["--frozen-lockfile", "--ignore-scripts", "--offline"])
    assert.ok(args.includes(flag));
  assert.deepEqual(pnpmArgsWithInstallDefaults(args), args);
  assert.throws(() => pnpmArgsWithInstallDefaults(["install", "--force"]), /force repair/);
  assert.throws(() => pnpmArgsWithInstallDefaults(["install", "--no-frozen-lockfile"]), /unlocked/);
  assert.deepEqual(pnpmArgsWithInstallDefaults(["build"]), ["build"]);
});

test("downloads the database prebuild explicitly instead of falling back to a local C++ build", () => {
  // 路径必须用宿主分隔符拼：`sqlitePrebuildCommand` 用 node:path 的 `dirname` 取包目录，
  // 只认当前平台的分隔符。写死 Windows 路径会让这条断言只在 Windows 通过、其他平台必失败：
  // `dirname("D:\\a\\b.json")` 得到的是「.」而不是包目录。
  const packageDir = join("deps", "better-sqlite3");
  const packageJson = join(packageDir, "package.json");
  const prebuildBin = join("deps", "prebuild-install", "bin.js");
  const resolved = [];
  const result = sqlitePrebuildCommand({
    resolveModule: (request, options) => {
      resolved.push(request);
      if (request === "better-sqlite3/package.json") return packageJson;
      assert.deepEqual(options, { paths: [packageDir] });
      return prebuildBin;
    },
  });

  assert.equal(result.command, process.execPath);
  assert.deepEqual(result.args, [prebuildBin, "--verbose"]);
  assert.equal(result.cwd, packageDir);
  assert.deepEqual(resolved, ["better-sqlite3/package.json", "prebuild-install/bin.js"]);
});

test("healthy native modules never download; a successful downloader still needs an ABI load probe", async () => {
  await installSqlitePrebuild({
    probe: () => ({ status: 0 }),
    planCommand: () => assert.fail("must reuse healthy native module"),
  });
  let downloads = 0;
  await assert.rejects(
    installSqlitePrebuild({
      probe: () => ({ status: 1 }),
      planCommand: () => ({ command: "installer", args: [], cwd: "." }),
      runCommand: async () => {
        downloads++;
        return { status: 0 };
      },
    }),
    /cannot load under the service Node/,
  );
  assert.equal(downloads, 1);
});

test("reuses an existing production Web build even when sources change", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-build-"));
  const appDir = join(rootDir, "apps", "web", "src");
  const buildDir = join(rootDir, "apps", "web", ".next");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  const runtimeBin = join(runtimeBinDir, "next");
  await mkdir(appDir, { recursive: true });
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await writeFile(join(rootDir, "package.json"), '{"name":"runtime-build-test"}\n');
  await writeFile(join(appDir, "page.tsx"), "export default function Page() { return null; }\n");
  await writeFile(join(buildDir, "BUILD_ID"), "test-build\n");
  await writeFile(runtimeBin, "#!/usr/bin/env node\n");

  assert.equal(hasRuntimeWebBuild({ rootDir }), true);
  await writeFile(
    join(appDir, "page.tsx"),
    "export default function Page() { return <main />; }\n",
  );
  assert.equal(hasRuntimeWebBuild({ rootDir }), true);
  assert.equal(hasRuntimeWebBuild({ rootDir: join(rootDir, "missing") }), false);
});

test("regression: Git checkout 中缺少构建新鲜度标记时不复用生产构建（2026-09-13）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-build-stale-"));
  const buildDir = join(rootDir, "apps", "web", ".next");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await mkdir(join(rootDir, ".git"), { recursive: true });
  await writeFile(join(buildDir, "BUILD_ID"), "old-build\n");
  await writeFile(join(runtimeBinDir, "next"), "#!/usr/bin/env node\n");

  assert.equal(hasRuntimeWebBuild({ rootDir }), true);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

test("regression: 构建标记与当前 HEAD 匹配且源码未变才复用（2026-09-13）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-build-current-"));
  const buildDir = join(rootDir, "apps", "web", ".next");
  const pagePath = join(rootDir, "apps", "web", "src", "page.tsx");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await mkdir(join(rootDir, "apps", "web", "src"), { recursive: true });
  await writeFile(join(rootDir, "package.json"), '{"name":"runtime-build-test"}\n');
  await writeFile(join(rootDir, ".gitignore"), ".next/\nnode_modules/\n");
  await writeFile(join(rootDir, "page.tsx"), "export default function Page() { return null; }\n");
  await writeFile(pagePath, "export default function Page() { return null; }\n");
  await writeFile(join(buildDir, "BUILD_ID"), "current-build\n");
  await writeFile(join(runtimeBinDir, "next"), "#!/usr/bin/env node\n");

  const init = spawnSync("git", ["init"], { cwd: rootDir, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  for (const args of [
    ["config", "user.name", "Runtime Build Test"],
    ["config", "user.email", "runtime-build@example.invalid"],
    ["add", ".gitignore", "package.json", "page.tsx", "apps/web/src/page.tsx"],
    ["commit", "-m", "base"],
  ]) {
    const result = spawnSync("git", args, { cwd: rootDir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" });
  assert.equal(head.status, 0, head.stderr);
  const builtAt = new Date();
  await writeFile(
    join(buildDir, "muvka-build.json"),
    `${JSON.stringify({
      version: 1,
      gitHead: head.stdout.trim(),
      workingTree: "clean",
      builtAt: builtAt.toISOString(),
    })}\n`,
  );
  await touchAfter(pagePath, builtAt, -60_000);

  // HEAD 与构建标记一致且工作区干净：直接复用这份构建。
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);
  // 构建之后又改了源码：HEAD 没动但工作区变脏，新鲜度只能回落到构建时间戳，
  // 这份构建不得复用（见提交 99bcc95a：脏工作区按源码 mtime 判，而不是按 HEAD 判，
  // 于是既保住这条保护，也不必因为任何无关脏文件重建）。
  await writeFile(pagePath, "export default function Page() { return <main />; }\n");
  await touchAfter(pagePath, builtAt, 60_000);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

test("regression: 浏览器壳缺少生产构建时先构建再申请运行实例（2026-09-23）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-launch-"));
  const calls = [];
  const runtime = await launchRuntime({
    ensureBuild: () =>
      ensureRuntimeWebBuild({
        rootDir,
        runBuild: (args) => {
          if (args[0] === "exec") {
            assert.deepEqual(args, [
              "exec",
              "turbo",
              "run",
              "build",
              "--filter=@muvka/web...",
              "--filter=!@muvka/web",
            ]);
            calls.push("dependencies");
            return;
          }
          assert.deepEqual(args, runtimeWebBuildArgs());
          calls.push("build");
        },
      }),
    resolveLayout: () => {
      calls.push("layout");
      return { rootDir };
    },
    findReusable: async () => {
      calls.push("probe");
      return null;
    },
    acquireInstance: async () => {
      calls.push("acquire");
      return { kind: "new" };
    },
    start: () => {
      calls.push("start");
      return { origin: "http://localhost:4520" };
    },
    log: () => {},
  });
  assert.equal(runtime.origin, "http://localhost:4520");
  assert.deepEqual(calls, ["layout", "probe", "dependencies", "build", "acquire", "start"]);

  await assert.rejects(
    launchRuntime({
      ensureBuild: () => {
        throw new Error("build failed");
      },
      resolveLayout: () => ({ rootDir }),
      findReusable: async () => null,
      acquireInstance: async () => assert.fail("failed build must not reserve runtime"),
      log: () => {},
    }),
    /build failed/,
  );
});

// 2026-09-24：二次打开必须复用已有的服务——不许在它下面重建（重建会清掉 `.next`），也不许报错。
test("regression: 二次打开复用运行中的服务，不重建、不报错（2026-09-24）", async () => {
  const calls = [];
  const logs = [];
  const reused = { kind: "reused", pid: 1, port: 4567, token: "t", stale: true };
  const runtime = await launchRuntime({
    ensureBuild: () => assert.fail("a reused service must never be rebuilt under"),
    resolveLayout: () => ({}),
    findReusable: async () => reused,
    acquireInstance: async () => assert.fail("nothing to reserve when reusing"),
    start: (_layout, instance) => {
      calls.push(instance.kind);
      return { origin: `http://127.0.0.1:${instance.port}` };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(runtime.origin, "http://127.0.0.1:4567");
  assert.deepEqual(calls, ["reused"]);
  assert.match(logs.join("\n"), /already running; reusing it/);
  assert.match(logs.join("\n"), /older version/);
});

test("regression: 无 Git 的便携构建保留复用能力且拒绝未知 marker 版本（2026-09-13）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-build-portable-"));
  const buildDir = join(rootDir, "apps", "web", ".next");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await writeFile(join(buildDir, "BUILD_ID"), "portable-build\n");
  await writeFile(join(runtimeBinDir, "next"), "#!/usr/bin/env node\n");
  await writeFile(join(buildDir, "muvka-build.json"), '{"version":1}\n');

  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);
  await writeFile(join(buildDir, "muvka-build.json"), '{"version":2}\n');
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

async function sourceTreeFixture({ name, builtAt }) {
  const rootDir = await mkdtemp(join(tmpdir(), name));
  const buildDir = join(rootDir, "apps", "web", ".next");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  const sourceFile = join(rootDir, "apps", "web", "src", "page.tsx");
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await mkdir(join(rootDir, "apps", "web", "src"), { recursive: true });
  await writeFile(join(buildDir, "BUILD_ID"), "source-tree-build\n");
  await writeFile(join(runtimeBinDir, "next"), "#!/usr/bin/env node\n");
  await writeFile(sourceFile, "export default function Page() { return null; }\n");
  await writeFile(
    join(buildDir, "muvka-build.json"),
    `${JSON.stringify(builtAt ? { version: 1, builtAt: builtAt.toISOString() } : { version: 1 })}\n`,
  );
  return { rootDir, sourceFile };
}

async function touchAfter(file, base, offsetMs) {
  const stamp = new Date(base.getTime() + offsetMs);
  await utimes(file, stamp, stamp);
}

test("regression: 无 Git 的源码树按源码时间判定新鲜度（2026-09-21）", async () => {
  const builtAt = new Date();
  const { rootDir, sourceFile } = await sourceTreeFixture({
    name: "muvka-runtime-build-source-tree-",
    builtAt,
  });

  await touchAfter(sourceFile, builtAt, -60_000);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);

  await touchAfter(sourceFile, builtAt, 60_000);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

// 回归来源：2026-10-07「一键启动变慢」排查——写复盘、写助手记忆曾被算成源码变更，
// 于是每次双击都在启动前跑一次 1.5–2 分钟的整包重建。
test("regression: 不参与构建的仓库目录不计入构建输入（2026-10-07）", async () => {
  const builtAt = new Date();
  const { rootDir, sourceFile } = await sourceTreeFixture({
    name: "muvka-runtime-build-unrelated-dirs-",
    builtAt,
  });
  await touchAfter(sourceFile, builtAt, -60_000);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);

  // docs/ 是纯 Markdown，release/ 是打包产物，.workbuddy-ai/ 是助手的工作区数据，
  // .tmp/ 是依赖修复与审计脚本的暂存目录：都不参与 Web 构建，
  // 比构建时间新也不能让这份构建被判成过期。
  // .next-verify 是运行实例存活时的隔离构建产物，
  // 它的 mtime 比构建新是常态，同样不算源码变化。
  const unrelated = [
    join(rootDir, "docs", "fixlog", "2026-10-07-probe.md"),
    join(rootDir, "release", "Muvka-Windows-x64", "manifest.json"),
    join(rootDir, ".workbuddy-ai", "memory", "2026-10-07.md"),
    join(rootDir, ".tmp", "2026-10-07-audit-gate.log"),
    join(rootDir, ".tmp-visual-check", "muvka.sqlite-wal"),
    join(rootDir, "apps", "web", ".next-verify", "static", "chunks", "latest.js"),
  ];
  for (const file of unrelated) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "unrelated\n");
    await touchAfter(file, builtAt, 60_000);
  }
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);

  // 对照：真正的构建输入比构建时间新时，仍然必须重建。
  await touchAfter(sourceFile, builtAt, 60_000);
  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

test("regression: 无 Git 的源码树缺少构建时间戳时不复用（2026-09-21）", async () => {
  const { rootDir } = await sourceTreeFixture({
    name: "muvka-runtime-build-no-timestamp-",
    builtAt: null,
  });

  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), false);
});

test("regression: 便携运行时不带 src，配置文件再新也复用随包产物（2026-09-21）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-build-shipped-"));
  const webDir = join(rootDir, "apps", "web");
  const buildDir = join(webDir, ".next");
  const runtimeBinDir = join(webDir, "node_modules", "next", "dist", "bin");
  await mkdir(buildDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });
  await writeFile(join(buildDir, "BUILD_ID"), "shipped-build\n");
  await writeFile(join(runtimeBinDir, "next"), "#!/usr/bin/env node\n");
  // 打包脚本会把 .next 原样复制（mtime 变成打包时刻）并删掉 src；此处不给 builtAt，
  // 复现"复制过来的产物时间晚于构建时间"这一最容易误判为过期的情形。
  await writeFile(join(buildDir, "muvka-build.json"), '{"version":1}\n');
  await writeFile(join(webDir, "package.json"), '{"name":"@muvka/web"}\n');
  await writeFile(join(webDir, "next.config.ts"), "export default {};\n");

  assert.equal(hasCurrentRuntimeWebBuild({ rootDir }), true);
});

test("regression: does not reuse a production build when its Web runtime dependency is missing (20260816)", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-runtime-dependency-"));
  const buildDir = join(rootDir, "apps", "web", ".next");
  const runtimeBinDir = join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin");
  const runtimeBin = join(runtimeBinDir, "next");
  await mkdir(buildDir, { recursive: true });
  await writeFile(join(buildDir, "BUILD_ID"), "test-build\n");

  assert.equal(hasRuntimeWebBuild({ rootDir }), false);

  await mkdir(runtimeBinDir, { recursive: true });
  await writeFile(runtimeBin, "#!/usr/bin/env node\n");
  assert.equal(hasRuntimeWebBuild({ rootDir }), true);
});

test("detects registry tarball network failures without treating lockfile errors as mirrors", () => {
  assert.equal(
    isRegistryNetworkFailure({
      stderr: "GET https://registry.npmjs.org/ai/-/ai-7.0.15.tgz error (ETIMEDOUT). Will retry.",
    }),
    true,
  );
  assert.equal(
    isRegistryNetworkFailure({
      stderr: "ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile.",
    }),
    false,
  );
});

test("switches registry on cache fetch failure without deleting existing dependencies", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-install-fallback-"));
  mkdirSync(join(rootDir, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(rootDir, "node_modules", ".pnpm", "partial"), "leftover");

  const calls = [];
  await pnpmWithRegistryFallback(["fetch", "--frozen-lockfile"], {
    cwd: rootDir,
    registries: [
      {
        name: "npmjs",
        registry: "https://registry.npmjs.org/",
      },
      {
        name: "aliyun",
        registry: "https://registry.npmmirror.com/",
      },
    ],
    log: (message) => calls.push(["log", message]),
    echoOutput: false,
    resolveCommand: (args) => ["pnpm", args, { shell: false }],
    runCommand: (_command, _args, options) => {
      calls.push(["run", options.env.npm_config_registry]);
      if (calls.filter(([kind]) => kind === "run").length === 1) {
        return {
          status: 1,
          stdout: "",
          stderr: "GET https://registry.npmjs.org/ai/-/ai-7.0.15.tgz error (ETIMEDOUT).",
        };
      }
      mkdirSync(join(rootDir, "node_modules"), { recursive: true });
      writeFileSync(join(rootDir, "node_modules", ".modules.yaml"), "installed");
      return { status: 0, stdout: "", stderr: "" };
    },
  });

  assert.deepEqual(
    calls.filter(([kind]) => kind === "run").map(([, registry]) => registry),
    ["https://registry.npmjs.org/", "https://registry.npmmirror.com/"],
  );
  assert.equal(existsSync(join(rootDir, ".tmp", "stale-install")), false);
  assert.equal(existsSync(join(rootDir, "node_modules", ".modules.yaml")), true);
  assert.equal(
    await readFile(join(rootDir, "node_modules", ".pnpm", "partial"), "utf8"),
    "leftover",
  );
});

test("does not switch registry for non-network install failures", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-install-lockfile-"));
  const calls = [];

  await assert.rejects(
    () =>
      pnpmWithRegistryFallback(["fetch", "--frozen-lockfile"], {
        cwd: rootDir,
        registries: [
          {
            name: "npmjs",
            registry: "https://registry.npmjs.org/",
          },
          {
            name: "aliyun",
            registry: "https://registry.npmmirror.com/",
          },
        ],
        log: () => {},
        echoOutput: false,
        resolveCommand: (args) => ["pnpm", args, { shell: false }],
        runCommand: (_command, _args, options) => {
          calls.push(options.env.npm_config_registry);
          return {
            status: 1,
            stdout: "",
            stderr: "ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile.",
          };
        },
      }),
    /failed with npmjs/,
  );
  assert.deepEqual(calls, ["https://registry.npmjs.org/"]);
});

test("wall deadline advances to next cache source; cancellation and kill failure never retry", async () => {
  const registries = [
    { name: "first", registry: "https://first.invalid" },
    { name: "second", registry: "https://second.invalid" },
  ];
  for (const failure of [
    { timedOut: true },
    { cancelled: true },
    { error: new Error("kill failed") },
  ]) {
    let calls = 0;
    const result = pnpmWithRegistryFallback(["fetch", "--frozen-lockfile"], {
      registries,
      log: () => {},
      resolveCommand: (args) => ["pnpm", args, {}],
      runCommand: async (_command, _args, options) => {
        assert.equal(options.timeoutMs, 120_000);
        calls++;
        return calls === 1 ? { status: null, ...failure } : { status: 0 };
      },
    });
    if (failure.timedOut) {
      await result;
      assert.equal(calls, 2);
    } else {
      await assert.rejects(result, /cancelled|kill failed/);
      assert.equal(calls, 1);
    }
  }
});

test("failed cache preparation preserves live dependencies and lockfile; never runs install", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-fetch-failure-"));
  mkdirSync(join(rootDir, "node_modules"));
  writeFileSync(join(rootDir, "node_modules", "keep"), "working runtime");
  writeFileSync(join(rootDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await assert.rejects(
    prepareWorkspaceDependencies({
      rootDir,
      fetchDependencies: async (_args, options) => {
        assert.notEqual(options.cwd, rootDir);
        assert.equal(
          await readFile(join(options.cwd, "pnpm-lock.yaml"), "utf8"),
          "lockfileVersion: '9.0'\n",
        );
        throw new Error("slow source");
      },
      runCommand: () => assert.fail("must not install after failed fetch"),
    }),
    /slow source/,
  );
  assert.equal(await readFile(join(rootDir, "node_modules", "keep"), "utf8"), "working runtime");
  assert.equal(await readFile(join(rootDir, "pnpm-lock.yaml"), "utf8"), "lockfileVersion: '9.0'\n");
});

test("successful preparation installs offline exactly once and never retries a failed install", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-offline-install-"));
  const calls = [];
  await assert.rejects(
    prepareWorkspaceDependencies({
      rootDir,
      fetchDependencies: async () => calls.push("fetch"),
      resolveCommand: (args) => ["pnpm", args, {}],
      runCommand: async (_command, args) => {
        calls.push("install");
        assert.ok(args.includes("--offline"));
        assert.ok(args.includes("--frozen-lockfile"));
        assert.ok(args.includes("--ignore-scripts"));
        return { status: 1, stderr: "bad dependency" };
      },
    }),
    /no force repair/,
  );
  assert.deepEqual(calls, ["fetch", "install"]);
});

test("terminates the spawned web process tree on Windows", () => {
  const calls = [];
  const child = {
    killed: false,
    pid: 1234,
    kill: () => calls.push(["kill"]),
  };

  terminateProcessTree(child, {
    platform: "win32",
    runCommand: (command, args, options) => {
      calls.push([command, args, options]);
      return { status: 0 };
    },
  });

  assert.deepEqual(calls, [["taskkill", ["/PID", "1234", "/T", "/F"], { allowFailure: true }]]);
});

test("terminates spawned process directly outside Windows", () => {
  const killed = [];
  const child = {
    killed: false,
    pid: 1234,
    kill: () => killed.push(["child.kill"]),
  };

  terminateProcessTree(child, {
    platform: "darwin",
    killProcess: (pid, signal) => killed.push([pid, signal]),
  });

  assert.deepEqual(killed, [[-1234, "SIGTERM"]]);
});

test("spawns pnpm in its own process group on macOS", () => {
  assert.deepEqual(pnpmSpawnOptions({ platform: "darwin", shell: false }), {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    shell: false,
    detached: true,
  });
});

test("keeps pnpm spawn attached on Windows because taskkill owns tree cleanup", () => {
  assert.deepEqual(pnpmSpawnOptions({ platform: "win32", shell: false }), {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    shell: false,
    detached: false,
  });
});

test("a failed menu action reports and returns instead of exiting the menu", async () => {
  const lines = [];
  const outcome = await runMenuAction(
    () => {
      throw new Error("git conflict");
    },
    { log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) },
  );

  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /git conflict/);
  assert.ok(lines.some((line) => line.includes("ERROR: git conflict")));
  assert.ok(lines.some((line) => line.includes("已返回主菜单")));
});

test("a successful menu action reports ok and runs exactly once", async () => {
  let runs = 0;
  const lines = [];
  const outcome = await runMenuAction(
    () => {
      runs += 1;
    },
    { log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) },
  );

  assert.deepEqual(outcome, { ok: true });
  assert.equal(runs, 1);
  assert.equal(lines.length, 0);
});

test("non-Error throwaways are stringified into the menu report", async () => {
  const outcome = await runMenuAction(() => {
    throw "plain string failure";
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.message, "plain string failure");
});

test("registers SIGHUP cleanup on macOS without killing the menu process", () => {
  const calls = [];
  const handlers = new Map();
  const processLike = {
    pid: 4321,
    once: (signal, handler) => handlers.set(signal, handler),
    kill: (pid, signal) => calls.push(["kill", pid, signal]),
  };

  installShellExitCleanup(() => calls.push(["cleanup"]), {
    platform: "darwin",
    processLike,
  });
  handlers.get("SIGHUP")();

  assert.deepEqual(calls, [["cleanup"]]);
});

test("skips remote branch deletion when the merge already removed it", () => {
  const events = [];

  pushPrAndMerge("work/test", {
    gitCommand: (args, options) => {
      events.push(["git", args, options]);
      if (args[0] === "ls-remote") return { status: 2, stdout: "", stderr: "" };
      return { status: 0, stdout: "" };
    },
    ghCommand: (args, options) => {
      events.push(["gh", args, options]);
      if (args[1] === "view") return { status: 0, stdout: "https://example.invalid/pr/1\n" };
      return { status: 0, stdout: "" };
    },
    alignMain: () => events.push(["align-main"]),
    commitSubjects: () => ["feat: work [skip ci]", "chore: bump patch version [skip ci]"],
    log: (message) => events.push(["log", message]),
  });

  assert.deepEqual(events, [
    ["git", ["push", "-u", "origin", "HEAD:work/test", "--force-with-lease"], undefined],
    [
      "gh",
      ["pr", "view", "work/test", "--json", "url", "-q", ".url"],
      { capture: true, allowFailure: true },
    ],
    ["log", "PR already exists: https://example.invalid/pr/1"],
    ["gh", ["pr", "edit", "work/test", "--title", "feat: work [skip ci]"], undefined],
    [
      "gh",
      ["pr", "merge", "work/test", "--squash", "--subject", "feat: work [skip ci]"],
      undefined,
    ],
    [
      "git",
      ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/work/test"],
      { capture: true, allowFailure: true },
    ],
    ["git", ["fetch", "--prune", "origin"], undefined],
    ["git", ["switch", "main"], undefined],
    ["align-main"],
    ["git", ["branch", "-D", "work/test"], undefined],
    ["log", "Merged into origin/main and cleaned up the work branch."],
  ]);
});

test("silently deletes a remote work branch that remains after merge", () => {
  const events = [];

  pushPrAndMerge("work/test", {
    gitCommand: (args, options) => {
      events.push(["git", args, options]);
      return { status: 0, stdout: "", stderr: "" };
    },
    ghCommand: (args, options) => {
      events.push(["gh", args, options]);
      if (args[1] === "view") return { status: 0, stdout: "https://example.invalid/pr/1\n" };
      return { status: 0, stdout: "" };
    },
    alignMain: () => events.push(["align-main"]),
    commitSubjects: () => ["feat: work [skip ci]"],
    log: (message) => events.push(["log", message]),
  });

  assert.deepEqual(events.slice(5, 7), [
    [
      "git",
      ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/work/test"],
      { capture: true, allowFailure: true },
    ],
    ["git", ["push", "origin", "--delete", "work/test"], { capture: true, allowFailure: true }],
  ]);
});

test("regression: a new PR gets an explicit [skip ci] title from the first user commit, not the branch name（2026-10-05 submit-merge 标题缺 skip ci）", () => {
  const ghCalls = [];

  pushPrAndMerge("work/skills-test-dist-race", {
    gitCommand: () => ({ status: 0, stdout: "", stderr: "" }),
    ghCommand: (args) => {
      ghCalls.push(args);
      if (args[1] === "view") return { status: 1, stdout: "" };
      return { status: 0, stdout: "" };
    },
    alignMain: () => {},
    commitSubjects: () => ["fix: skills test dist race", "chore: bump patch version [skip ci]"],
    log: () => {},
  });

  const create = ghCalls.find((args) => args[1] === "create");
  assert.equal(create[create.indexOf("--title") + 1], "fix: skills test dist race [skip ci]");
  assert.ok(create.includes("--body"));
  assert.ok(!create.includes("--fill"));
  const merge = ghCalls.find((args) => args[1] === "merge");
  assert.equal(merge[merge.indexOf("--subject") + 1], "fix: skills test dist race [skip ci]");
});

test("launcherPrTitle skips launcher-owned commits, keeps an existing tag, and falls back to the branch", () => {
  assert.equal(withSkipCi("feat: x"), "feat: x [skip ci]");
  assert.equal(withSkipCi("feat: x [skip ci]"), "feat: x [skip ci]");
  assert.equal(withSkipCi("feat: x\n\nbody"), "feat: x [skip ci]\n\nbody");
  assert.equal(
    launcherPrTitle(["chore: bump patch version", "feat: real [skip ci]"], "work/a"),
    "feat: real [skip ci]",
  );
  assert.equal(
    launcherPrTitle(["chore: bump patch version [skip ci]"], "work/a"),
    "work/a [skip ci]",
  );
  assert.equal(launcherPrTitle([], "work/a"), "work/a [skip ci]");
});

test("normalizes tracked text files to the repository line-ending policy", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-eol-"));
  await mkdir(join(rootDir, "tools"), { recursive: true });
  await writeFile(join(rootDir, "README.md"), "one\r\ntwo\r\n");
  await writeFile(join(rootDir, "tools", "run.cmd"), "echo one\necho two\n");

  normalizeTrackedTextFileLineEndings({
    rootDir,
    trackedFiles: () => ["README.md", "tools/run.cmd"],
  });

  assert.equal(await readFile(join(rootDir, "README.md"), "utf8"), "one\ntwo\n");
  assert.equal(
    await readFile(join(rootDir, "tools", "run.cmd"), "utf8"),
    "echo one\r\necho two\r\n",
  );
});

test("does not auto-stage suspicious untracked credentials", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "muvka-stage-guard-"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: rootDir, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Stage Guard Test");
  git("config", "user.email", "stage-guard@example.invalid");
  await writeFile(join(rootDir, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-m", "base");
  await writeFile(join(rootDir, ".env.local"), "SECRET=do-not-stage\n");

  assert.throws(() => stageWorkspaceChanges({ rootDir }), /suspicious untracked files/);
  assert.match(git("status", "--porcelain"), /\.env\.local/);
});

test("patch version bump is committed locally so it rides in the pull request", async () => {
  const events = [];

  const result = await commitPatchVersionBump({
    gitCommand: (args) => events.push(["git", args]),
    bump: async ({ bump }) => {
      events.push(["bump", bump]);
      return {
        previousVersion: "0.2.21",
        nextVersion: "0.2.22",
        files: ["/repo/package.json", "/repo/apps/web/package.json"],
      };
    },
    log: (message) => events.push(["log", message]),
  });

  assert.deepEqual(result, { previousVersion: "0.2.21", nextVersion: "0.2.22" });
  assert.deepEqual(events, [
    ["bump", "patch"],
    ["git", ["add", "/repo/package.json", "/repo/apps/web/package.json"]],
    ["git", ["commit", "-m", "chore: bump patch version [skip ci]"]],
    ["log", "Bumped version 0.2.21 -> 0.2.22"],
  ]);
});

test("a stale version bump is dropped before rebasing so it cannot conflict", () => {
  const events = [];

  const dropped = dropOwnVersionBumpCommit({
    gitCommand: (args) => events.push(args),
    headSubject: () => "chore: bump patch version [skip ci]",
    headSha: () => "launcher-commit",
    commitSha: "launcher-commit",
  });

  assert.equal(dropped, true);
  assert.deepEqual(events, [["reset", "--hard", "HEAD~1"]]);
});

test("dropping the version bump never rewrites a commit the launcher did not create", () => {
  const events = [];

  const dropped = dropOwnVersionBumpCommit({
    gitCommand: (args) => events.push(args),
    headSubject: () => "feat: real work that must survive",
    headSha: () => "user-commit",
    commitSha: "user-commit",
  });

  assert.equal(dropped, false);
  assert.deepEqual(events, []);
});

test("regression: a retry reuses a patch bump already ahead of origin/main（2026-09-13 提交重试版本复用）", () => {
  const calls = [];
  const found = hasVersionBumpAhead({
    captureCommand: (command, args) => {
      calls.push([command, args]);
      return "fix: validated corrections\nchore: bump patch version\nfeat: homepage";
    },
  });

  assert.equal(found, true);
  assert.deepEqual(calls, [["git", ["log", "--format=%s", "origin/main..HEAD"]]]);
  assert.equal(
    hasVersionBumpAhead({ captureCommand: () => "fix: unrelated\nchore: bump minor version" }),
    false,
  );
});
