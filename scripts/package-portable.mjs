#!/usr/bin/env node
/**
 * 打出 Windows x64 的绿色试用包：`release/MarkArtLand-Trial-Windows-x64/`。
 *
 * 进程角色：打包脚本。调用方是 `pnpm package:portable`（流程说明见 docs/DEVELOPMENT.md 的
 * Windows portable trial package 一节）；只支持 Windows x64。
 *
 * 产物结构（`requiredPortablePaths` 里是启动后一旦缺件就会失败的清单）：
 *   `MarkArtLand.exe`   C# 编译的 GUI 启动器（`scripts/portable-windows-launcher.cs`）
 *   `runtime/node.exe`  包内自带的 Node
 *   `runtime/boot.cjs`  压缩内联的启动引导，负责调用 `portable-launcher.mjs`
 *   `app/`              Next 产物与生产依赖（`app/apps/web`、`app/scripts/runtime-host.mjs`）
 *   `使用说明.txt`、`manifest.json`
 *
 * 路径语义：staging/final 目录、`assertInside` 的父子路径都是宿主文件系统路径；manifest 条目与
 * `requiredPortablePaths` 用的是以正斜杠书写的包内相对路径。
 *
 * 不变量：staging 目录以 `.` 开头且带 pid；发布是「改名换位 + 失败回滚」；包里不得含源码、
 * 测试、sourcemap 与 `.next/cache`；SQLite 原生模块必须能在包内 node 里加载成功。
 * 缺件清单与引导产物由 `scripts/package-portable.test.mjs` 守住。
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { resolveWebBuildDistDir } from "./web-dist-dir.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 发布目录名，同时就是压缩包解压后的文件夹名。 */
const RELEASE_NAME = "MarkArtLand-Trial-Windows-x64";
const RELEASE_ROOT = join(ROOT, "release");
const FINAL_DIR = join(RELEASE_ROOT, RELEASE_NAME);
/** pnpm deploy 之后要用真实文件替换的 workspace 包（顺序无关）。 */
const WORKSPACE_PACKAGES = ["shared", "db", "agent", "skills", "providers", "tasks"];
/** 编译期注入的版本标记，决定 `shouldEnforceTrial` 是否启用试用限制。 */
const TRIAL_BUILD_ENV = "trial";

/**
 * 打包构建的 Web 输出目录决策；与 `next-build.mjs` 共用同一个避让判定。
 *
 * 运行实例存活时打包改用 `.next-verify`，仓库 `.next`（正被服务）构建、拷贝、清理全程不碰；
 * 无实例时返回 `.next`，行为与没有避让机制时完全一致。`env` 供测试注入。
 */
export function resolvePortableWebDistDir(env = process.env) {
  return resolveWebBuildDistDir({ cwd: join(ROOT, "apps", "web"), env });
}

/**
 * 同步跑一条命令，stdio 直通；非 0 退出即抛错。
 *
 * Windows 上非 `.exe` 命令（如 pnpm 的 shim）需要 shell 才能执行，其他平台直接 spawn，
 * 两种平台都分别考虑过。
 */
function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: "inherit",
    shell: process.platform === "win32" && !command.endsWith(".exe"),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
}

/**
 * 运行 pnpm：优先用 `npm_execpath`（pnpm 通过它把 pnpm 自己的 JS 入口传给子进程），
 * 这样在没有全局 pnpm 命令的环境里也能跑；退回平台对应的命令名。
 */
function pnpm(args, options = {}) {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
    return run(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  return run(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, options);
}

/**
 * 新 deploy 将共享锁转换为隔离冻结锁；hoisted 依赖是实体目录，目录移动后仍可解析。
 * legacy 的 hoisted 分支会禁用锁文件，不能使用。注入选项只作用于 deploy，不修改工作区安装。
 */
export function deployPortableDependencies(webRoot, { runDeploy = pnpm } = {}) {
  runDeploy([
    "--filter",
    "@markartland/web",
    "deploy",
    "--prod",
    "--ignore-scripts",
    "--config.inject-workspace-packages=true",
    "--config.node-linker=hoisted",
    webRoot,
  ]);
  assertPortableTreeHasNoLinks(webRoot);
}

/** 拒绝任何残留符号链接/junction；不递归解引用依赖环，也不依赖启动时改写链接。 */
export function assertPortableTreeHasNoLinks(root) {
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink() || lstatSync(path).isSymbolicLink()) {
        throw new Error(`Portable package is not relocatable: linked path ${path}`);
      }
      if (entry.isDirectory()) visit(path);
    }
  };
  visit(root);
}

/**
 * 快照并恢复 `node_modules` 的安装元数据，包住 `pnpm deploy`。
 *
 * `pnpm deploy` 会改写仓库 node_modules 的这几个元数据文件，进而让后续开发构建认为依赖状态变了；
 * 打包结束（无论成败）还原，保证打包是只读地借用工作区。
 */
function withPreservedInstallMetadata(callback) {
  const metadataRoot = join(ROOT, "node_modules");
  const names = [".modules.yaml", ".package-map.json", ".pnpm-workspace-state-v1.json"];
  const snapshots = names.map((name) => {
    const path = join(metadataRoot, name);
    return { path, contents: existsSync(path) ? readFileSync(path) : null };
  });
  try {
    return callback();
  } finally {
    for (const snapshot of snapshots) {
      if (snapshot.contents) writeFileSync(snapshot.path, snapshot.contents);
    }
  }
}

/**
 * 断言 `child` 落在 `parent` 之内，否则抛错。
 *
 * 用于两处：staging 目录必须在 `release/` 下；pnpm 生成的 junction 目标必须在包内。
 * 路径逃逸（`..` 或指向别处的绝对路径）在打包这种「整目录改名/删除」的流程里代价很高。
 */
export function assertInside(parent, child) {
  const value = relative(resolve(parent), resolve(child));
  if (!value || value === ".." || value.startsWith(`..${sep}`) || isAbsolute(value)) {
    throw new Error(`Unsafe portable path: ${child}`);
  }
}

/** 递归删除只作用于显式父目录的严格子路径，删除前重新核验计算结果。 */
function removeTree(parent, child, remove = rmSync) {
  assertInside(parent, child);
  remove(child, { recursive: true, force: true });
}

/** 递归复制目录；源目录不存在直接抛错，缺件要在打包时暴露而不是产出一个缺文件的包。 */
function copyDirectory(source, target) {
  if (!existsSync(source)) throw new Error(`Required source directory missing: ${source}`);
  cpSync(source, target, { recursive: true, force: true });
}

/**
 * 把 `pnpm deploy` 产出的 `@markartland` 软链/虚拟store条目替换成真实文件。
 *
 * `pnpm deploy` 会给 workspace 依赖建链接；绿色包拷走后链接失效，所以这里用
 * `package.json` + `dist`（`db` 还要 `drizzle` 迁移）覆盖成实体目录，并删掉 `.pnpm` 里
 * `@markartland+*` 的副本，避免同一个包存在两份互相不一致的代码。
 */
function replaceWorkspacePackages(webRoot) {
  const scopeRoot = join(webRoot, "node_modules", "@markartland");
  mkdirSync(scopeRoot, { recursive: true });
  for (const name of WORKSPACE_PACKAGES) {
    const source = join(ROOT, "packages", name);
    const target = join(scopeRoot, name);
    removeTree(webRoot, target);
    mkdirSync(target, { recursive: true });
    copyFileSync(join(source, "package.json"), join(target, "package.json"));
    copyDirectory(join(source, "dist"), join(target, "dist"));
    if (name === "db") copyDirectory(join(source, "drizzle"), join(target, "drizzle"));
  }

  const virtualStore = join(webRoot, "node_modules", ".pnpm");
  if (existsSync(virtualStore)) {
    for (const entry of readdirSync(virtualStore)) {
      if (entry.startsWith("@markartland+")) {
        removeTree(virtualStore, join(virtualStore, entry));
      }
    }
    removeTree(virtualStore, join(virtualStore, "node_modules", "@markartland"));
  }
}

/** 生产树里可以整目录删掉的目录名：测试、文档、示例与 CI 配置。 */
const PRUNED_DIRECTORY_NAMES = new Set([
  "__tests__",
  "test",
  "tests",
  "docs",
  "example",
  "examples",
  "benchmark",
  "benchmarks",
  ".github",
]);

/**
 * 精简生产依赖树：删测试/文档/示例目录，以及 `.d.ts`、sourcemap、readme/changelog 等文件。
 *
 * 符号链接不跟进去（新部署树会拒绝残留链接）；`license*` 文件保留，
 * 避免删掉随依赖分发的许可证。
 */
function pruneProductionTree(root) {
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (PRUNED_DIRECTORY_NAMES.has(entry.name)) {
          removeTree(root, path);
        } else {
          visit(path);
        }
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      const removableDocumentation =
        /^(readme|changelog|contributing|authors|history)(\..+)?$/.test(lower) &&
        !lower.startsWith("license");
      if (
        removableDocumentation ||
        lower.endsWith(".map") ||
        lower.endsWith(".d.ts") ||
        lower.endsWith(".d.mts") ||
        lower.endsWith(".d.cts") ||
        /\.(test|spec)\.[cm]?js$/.test(lower)
      ) {
        rmSync(path, { force: true });
      }
    }
  };
  visit(root);
}

/**
 * 把 better-sqlite3 的预编译 `.node` 放进部署树。
 *
 * 该二进制是安装时下载到 `apps/web/node_modules` 的，`pnpm deploy` 不保证带上；源必须是
 * 打包前就已存在（缺了直接报错，不做网络下载）。目标路径要先 `realpathSync` 解掉链接再校验
 * 是否仍落在包内，否则可能写到包外。
 */
function installNativeSqlite(webRoot) {
  const source = join(
    ROOT,
    "apps",
    "web",
    "node_modules",
    "better-sqlite3",
    "build",
    "Release",
    "better_sqlite3.node",
  );
  if (!existsSync(source))
    throw new Error("better-sqlite3 prebuilt binary is missing before packaging");
  const packageLink = join(webRoot, "node_modules", "better-sqlite3");
  const packageRoot = realpathSync(packageLink);
  assertInside(webRoot, packageRoot);
  const destination = join(packageRoot, "build", "Release", "better_sqlite3.node");
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

/**
 * 启动后一旦缺失就会失败的组件清单（包内相对路径，正斜杠书写）。
 *
 * 挑选口径：launcher 与宿主启动路径直接用到的东西——两个引导文件、app 的 package.json 与
 * 宿主脚本、Next 的 BUILD_ID、next 入口与 SQLite 包描述。`scripts/package-portable.test.mjs`
 * 逐项断言这份清单，增删组件要同步测试。
 */
export function requiredPortablePaths() {
  return [
    "MarkArtLand.exe",
    "runtime/node.exe",
    "runtime/boot.cjs",
    "app/package.json",
    "app/scripts/runtime-host.mjs",
    "app/apps/web/.next/BUILD_ID",
    "app/apps/web/node_modules/next/dist/bin/next",
    "app/apps/web/node_modules/better-sqlite3/package.json",
  ];
}

/**
 * 把启动器源码压成一段自解压的 boot：gzip + base64 内联，运行时用 data URL 动态 import。
 *
 * 内联前会设置 `MARKARTLAND_PORTABLE_APP_ROOT` 指向包内 `app/`（从 data URL 运行的模块没有目录
 * 概念，只能靠环境变量定位）；启动失败按 `[CODE] message` 打到 stderr 并置退出码 1。
 * 这只是防随手改包的基础混淆，不是安全边界。
 */
export function buildObfuscatedBoot(source) {
  const encoded = gzipSync(Buffer.from(source, "utf8"), { level: 9 }).toString("base64");
  return `"use strict";const{gunzipSync:g}=require("node:zlib"),{join:j}=require("node:path");process.env.MARKARTLAND_PORTABLE_APP_ROOT=j(__dirname,"..","app");const s=g(Buffer.from("${encoded}","base64")).toString("utf8");import("data:text/javascript;base64,"+Buffer.from(s).toString("base64")).then(m=>m.runPortableLauncher()).catch(e=>{console.error("["+(e.code||"PORTABLE_START_FAILED")+"] "+e.message);process.exitCode=1});`;
}

/**
 * 写 `runtime/` 下的启动组件：包内 node、压缩 boot，并编译 Windows GUI 启动器。
 *
 * `portable-launcher.mjs` 里引用 `trial-policy.mjs` 的那条 import 会被替换成内联 data URL
 * （boot 从 data URL 运行，相对路径解析不到包内文件）；`.exe` 用 .NET Framework 自带的
 * csc.exe 编译（系统组件，不需要额外安装），产物隐藏 Node 控制台、出错时弹 Windows 对话框。
 */
function writeLaunchers(stageRoot) {
  const policySource = readFileSync(join(ROOT, "scripts", "trial-policy.mjs"), "utf8");
  const policyUrl = `data:text/javascript;base64,${Buffer.from(policySource).toString("base64")}`;
  const launcherSource = readFileSync(
    join(ROOT, "scripts", "portable-launcher.mjs"),
    "utf8",
  ).replace('"./trial-policy.mjs"', `"${policyUrl}"`);
  const runtimeRoot = join(stageRoot, "runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  copyFileSync(process.execPath, join(runtimeRoot, "node.exe"));
  writeFileSync(join(runtimeRoot, "boot.cjs"), buildObfuscatedBoot(launcherSource), "utf8");
  const windowsRoot = process.env.WINDIR || "C:\\Windows";
  const compiler = join(windowsRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(compiler)) {
    throw new Error(`Windows C# compiler is missing: ${compiler}`);
  }
  run(compiler, [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    `/win32icon:${join(ROOT, "apps", "web", "public", "favicon.ico")}`,
    `/out:${join(stageRoot, "MarkArtLand.exe")}`,
    join(ROOT, "scripts", "portable-windows-launcher.cs"),
  ]);
}

/**
 * 写包内 `app/` 的运行时文件：精简的 `package.json` 与宿主脚本。
 *
 * `app/package.json` 只保留 name/version/private 与 `type: module`——它是 ESM 边界标记，
 * 不能带 scripts、dependencies 等开发期字段。宿主脚本必须放在 `app/scripts/` 下，
 * 因为 `portable-launcher` 按 `<appRoot>/scripts/runtime-host.mjs` 定位它。
 */
function writeRuntimeFiles(stageRoot) {
  const appRoot = join(stageRoot, "app");
  const rootPackage = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(
    join(appRoot, "package.json"),
    `${JSON.stringify({ name: rootPackage.name, version: rootPackage.version, private: true, type: "module" }, null, 2)}\n`,
  );
  mkdirSync(join(appRoot, "scripts"), { recursive: true });
  copyFileSync(
    join(ROOT, "scripts", "runtime-host.mjs"),
    join(appRoot, "scripts", "runtime-host.mjs"),
  );
}

/**
 * 写 `使用说明.txt`：保持目录结构、双击 exe、数据目录位置、试用截止日与「不是 DRM」的说明。
 *
 * 行尾固定 CRLF，Windows 记事本才不会连成一行。
 */
function writeReadme(stageRoot) {
  writeFileSync(
    join(stageRoot, "使用说明.txt"),
    [
      "MarkArtLand Windows x64 绿色试用版",
      "",
      "1. 保持本文件夹结构不变。",
      "2. 双击“MarkArtLand.exe”。",
      "3. 首次启动会在当前 Windows 用户目录创建 .markartland 数据目录。",
      "4. 试用期包含 2026-09-30 当天，2026-10-01 起停止使用。",
      "5. 本包已内置 Node、Next、SQLite 原生组件、数据库迁移和技能库。",
      "",
      "说明：这是本地离线试用限制与基础代码混淆，不等同于不可绕过的硬件 DRM。",
      "",
    ].join("\r\n"),
    "utf8",
  );
}

/** 文件内容的 sha256（十六进制小写），manifest 用。 */
function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** 递归收集文件（不含目录与符号链接），排序后返回；排序让 manifest 在重复打包间保持稳定。 */
function collectFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files.sort();
}

/**
 * 收集包内的目录链接（Windows junction），记录它相对包根的路径与目标。
 *
 * 这些链接由 pnpm 建在最内层的依赖目录里，存的是绝对目标路径；发布改名后必须按记录重建，
 * 否则链接指向已经改名的 staging 目录。目标不在包内的直接报错（见 `assertInside`）。
 * 返回的 `path`/`target` 都是包内相对路径（宿主路径语义，`sep` 分隔）。
 */
function collectPortableJunctions(root) {
  const junctions = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink() || lstatSync(path).isSymbolicLink()) {
        const target = realpathSync(path);
        assertInside(root, target);
        junctions.push({ path: relative(root, path), target: relative(root, target) });
      } else if (entry.isDirectory()) {
        visit(path);
      }
    }
  };
  visit(root);
  return junctions;
}

/**
 * 校验整棵包树，任何一项不合格都抛错（宁可打包失败，不出一个起不来的包）。
 *
 * 依次检查：
 *   1. `requiredPortablePaths` 全部存在，另加三个间接路径（解链接后的 SQLite 二进制、
 *      drizzle 迁移清单、技能库 dist）；
 *   2. 不含开发源码：`启动 MarkArtLand.cmd`、`apps/web/src`、`.next/cache` 与各 workspace 包的 `src`；
 *   3. `MarkArtLand.exe` 是像样的 PE 文件（大小 + `MZ` 头）；
 *   4. `.next` 下没有 sourcemap；
 *   5. 用包内 node.exe 实跑一次内存 SQLite 查询，验证原生模块 ABI 与目标 Node 匹配。
 */
function verifyPortableTree(stageRoot) {
  assertPortableTreeHasNoLinks(stageRoot);
  const missing = requiredPortablePaths().filter(
    (path) => !existsSync(join(stageRoot, ...path.split("/"))),
  );
  const webRoot = join(stageRoot, "app", "apps", "web");
  const sqliteLink = join(webRoot, "node_modules", "better-sqlite3");
  const additional = [
    join(realpathSync(sqliteLink), "build", "Release", "better_sqlite3.node"),
    join(webRoot, "node_modules", "@markartland", "db", "drizzle", "meta", "_journal.json"),
    join(webRoot, "node_modules", "@markartland", "skills", "dist", "library"),
  ];
  for (const path of additional) if (!existsSync(path)) missing.push(relative(stageRoot, path));
  if (missing.length) throw new Error(`Portable runtime is incomplete: ${missing.join(", ")}`);

  const forbidden = [
    join(stageRoot, "启动 MarkArtLand.cmd"),
    join(webRoot, "src"),
    join(webRoot, ".next", "cache"),
    ...WORKSPACE_PACKAGES.map((name) => join(webRoot, "node_modules", "@markartland", name, "src")),
  ].filter(existsSync);
  if (forbidden.length) {
    throw new Error(`Portable runtime still contains development sources: ${forbidden.join(", ")}`);
  }

  const executable = readFileSync(join(stageRoot, "MarkArtLand.exe"));
  if (executable.length < 4096 || executable[0] !== 0x4d || executable[1] !== 0x5a) {
    throw new Error("Portable Windows launcher is not a valid PE executable");
  }

  const sourceMaps = collectFiles(join(webRoot, ".next")).filter((path) => path.endsWith(".map"));
  if (sourceMaps.length) {
    throw new Error(`Portable runtime still contains source maps: ${sourceMaps[0]}`);
  }

  const nodeExe = join(stageRoot, "runtime", "node.exe");
  const result = spawnSync(
    nodeExe,
    [
      "-e",
      "const D=require('./node_modules/better-sqlite3');const d=new D(':memory:');if(d.prepare('select 1 v').get().v!==1)process.exit(2);d.close();console.log('SQLITE_ABI_OK')",
    ],
    { cwd: webRoot, encoding: "utf8" },
  );
  if (result.status !== 0 || !result.stdout.includes("SQLITE_ABI_OK")) {
    throw new Error(`Packaged SQLite ABI check failed: ${result.stderr || result.stdout}`);
  }
}

/**
 * 写 `manifest.json`：列出除自身外每个文件的包内相对路径、字节数与 sha256，另附总量与 node 版本。
 *
 * 条目路径用正斜杠（归档条目语义），跨平台一致；清单不覆盖 `manifest.json` 自身，
 * 所以它无法用来校验自己。
 */
function writeManifest(stageRoot) {
  const files = collectFiles(stageRoot).filter((path) => !path.endsWith(`${sep}manifest.json`));
  const entries = files.map((path) => ({
    path: relative(stageRoot, path).split(sep).join("/"),
    bytes: statSync(path).size,
    sha256: hashFile(path),
  }));
  writeFileSync(
    join(stageRoot, "manifest.json"),
    `${JSON.stringify(
      {
        product: "MarkArtLand",
        edition: "trial",
        platform: "win32-x64",
        node: process.version,
        files: entries.length,
        bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
        entries,
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * 把 staging 目录发布成正式发布目录：旧目录先改名备份，成功后再删备份，失败则回滚。
 *
 * 步骤：备份旧目录 → staging 改名为正式目录 → 重建 junction（指向新的绝对路径）→ 复验发布目录 →
 * 发布或复验失败：将新正式目录隔离为 failed，再原子恢复备份；恢复失败保留诊断并明确报错。
 * 备份/失败目录名带 pid 与唯一运行 ID，重试不会覆盖先前故障的旧包。复验成功后才清备份；
 * 清理备份失败保留已经复验的新包并抛错，不用可能已部分删除的备份替换好包。
 */
export function publishStage(
  stageRoot,
  {
    releaseRoot = RELEASE_ROOT,
    releaseName = RELEASE_NAME,
    verify = verifyPortableTree,
    fileSystem = { renameSync, rmSync, unlinkSync, symlinkSync },
  } = {},
) {
  const finalDir = join(releaseRoot, releaseName);
  const runId = `${process.pid}-${randomUUID()}`;
  const backup = join(releaseRoot, `.${releaseName}-previous-${runId}`);
  const failed = join(releaseRoot, `.${releaseName}-failed-${runId}`);
  assertInside(releaseRoot, stageRoot);
  assertInside(releaseRoot, finalDir);
  assertInside(releaseRoot, backup);
  assertInside(releaseRoot, failed);
  const junctions = collectPortableJunctions(stageRoot);
  let previousSaved = false;
  let published = false;
  try {
    if (existsSync(finalDir)) {
      fileSystem.renameSync(finalDir, backup);
      previousSaved = true;
    }
    fileSystem.renameSync(stageRoot, finalDir);
    published = true;
    for (const junction of junctions) {
      const path = join(finalDir, junction.path);
      const target = join(finalDir, junction.target);
      assertInside(finalDir, path);
      assertInside(finalDir, target);
      fileSystem.unlinkSync(path);
      fileSystem.symlinkSync(target, path, "junction");
    }
    verify(finalDir);
  } catch (error) {
    const recoveryErrors = [];
    if (published) {
      try {
        fileSystem.renameSync(finalDir, failed);
      } catch (failure) {
        recoveryErrors.push(failure);
      }
    }
    if (previousSaved && !recoveryErrors.length) {
      try {
        fileSystem.renameSync(backup, finalDir);
      } catch (failure) {
        recoveryErrors.push(failure);
      }
    }
    if (recoveryErrors.length) {
      const failure = new AggregateError(
        [error, ...recoveryErrors],
        `Portable publish rollback failed: ${[error, ...recoveryErrors].map((value) => value.message).join("; ")}. Previous: ${backup}; failed: ${failed}; final: ${finalDir}`,
        { cause: error },
      );
      failure.code = "PORTABLE_PUBLISH_ROLLBACK_FAILED";
      throw failure;
    }
    const failure = new Error(
      `Portable publish failed: ${error.message}. ${previousSaved ? "Previous package restored." : "No final package published."}${published ? ` Failed tree: ${failed}` : ""}`,
      { cause: error },
    );
    failure.code = "PORTABLE_PUBLISH_FAILED";
    throw failure;
  }
  if (previousSaved) removeTree(releaseRoot, backup, fileSystem.rmSync);
}

/**
 * 打完整包，返回发布目录路径；打印 `PORTABLE_READY/FILES/BYTES` 三行汇总。
 *
 * 顺序（后一步依赖前一步的产物）：
 *   1. 先用 `trial` 版本标记编译 workspace 包与 web，再 `pnpm deploy --prod` 出生产依赖树；
 *   2. 把仓库里构建好的 `.next` 与 `public` 拷进部署树，删掉 web 源码与开发配置，
 *      换成最小的 `next.config.mjs`（部署树的配置必须自带，不能再 import 仓库脚本）；
 *   3. 替换 workspace 包、装 SQLite 原生模块、精简依赖树、清 `.next/cache` 与 sourcemap；
 *   4. 写运行时文件、启动器、说明，整体校验后写 manifest，最后改名发布。
 * 结束后删掉本次构建用的仓库输出目录（这次构建只为打包，留着会与后续开发构建互相污染；
 * 运行实例存活时本次构建在 `.next-verify`，服务的 `.next` 不动）；失败时清理 staging 与
 * 同一输出目录后原样抛出。只允许 Windows x64，其他平台直接拒绝。
 */
export function packagePortable() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Windows x64 is required to build this portable edition");
  }
  mkdirSync(RELEASE_ROOT, { recursive: true });
  const stageRoot = join(RELEASE_ROOT, `.${RELEASE_NAME}-building-${process.pid}`);
  assertInside(RELEASE_ROOT, stageRoot);
  removeTree(RELEASE_ROOT, stageRoot);
  mkdirSync(join(stageRoot, "app", "apps"), { recursive: true });
  const webRoot = join(stageRoot, "app", "apps", "web");
  // 运行实例存活时构建改道 .next-verify，仓库 .next（正被服务）构建、拷贝、清理全程不碰；
  // 决策在 try 外取，失败清理路径也要用同一个目录。
  const { distDir: webDistDir } = resolvePortableWebDistDir();
  try {
    // 只有 web 构建注入 trial 标记；包不在时试用限制就不生效（shouldEnforceTrial）。
    const buildEnv = { ...process.env, NEXT_PUBLIC_MARKARTLAND_EDITION: TRIAL_BUILD_ENV };
    pnpm(["--filter", "./packages/*", "build"]);
    pnpm(["--filter", "@markartland/web", "build"], {
      env: { ...buildEnv, MARKARTLAND_NEXT_DIST_DIR: webDistDir },
    });
    withPreservedInstallMetadata(() => deployPortableDependencies(webRoot));
    copyDirectory(join(ROOT, "apps", "web", webDistDir), join(webRoot, ".next"));
    copyDirectory(join(ROOT, "apps", "web", "public"), join(webRoot, "public"));
    removeTree(webRoot, join(webRoot, "src"));
    // 开发配置文件一律不进包；next 只留下面这个手写的最小配置。
    for (const name of [
      "next.config.ts",
      "next-env.d.ts",
      "postcss.config.mjs",
      "tailwind.config.ts",
      "tsconfig.json",
      "vitest.config.ts",
    ]) {
      rmSync(join(webRoot, name), { force: true });
    }
    writeFileSync(
      join(webRoot, "next.config.mjs"),
      "export default { compress: true, poweredByHeader: false };\n",
    );
    replaceWorkspacePackages(webRoot);
    installNativeSqlite(webRoot);
    pruneProductionTree(join(webRoot, "node_modules"));
    removeTree(webRoot, join(webRoot, ".next", "cache"));
    // sourcemap 会把源码带回包里，逐个删掉而不是只删目录（.next 里散落各处）。
    for (const path of collectFiles(join(webRoot, ".next"))) {
      if (path.endsWith(".map")) rmSync(path, { force: true });
    }
    writeRuntimeFiles(stageRoot);
    writeLaunchers(stageRoot);
    writeReadme(stageRoot);
    verifyPortableTree(stageRoot);
    writeManifest(stageRoot);
    publishStage(stageRoot);
    // 打包用完就清掉本次构建用的目录，避免它（无实例时是 .next）与后续开发构建互相覆盖清单。
    removeTree(ROOT, join(ROOT, "apps", "web", webDistDir));
  } catch (error) {
    removeTree(RELEASE_ROOT, stageRoot);
    removeTree(ROOT, join(ROOT, "apps", "web", webDistDir));
    throw error;
  }
  const manifest = JSON.parse(readFileSync(join(FINAL_DIR, "manifest.json"), "utf8"));
  console.log(`PORTABLE_READY ${FINAL_DIR}`);
  console.log(`PORTABLE_FILES ${manifest.files}`);
  console.log(`PORTABLE_BYTES ${manifest.bytes}`);
  return FINAL_DIR;
}

// CLI 入口：失败只打 `PORTABLE_BUILD_FAILED <message>` 并置退出码 1，供调用方按前缀识别。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    packagePortable();
  } catch (error) {
    console.error(`PORTABLE_BUILD_FAILED ${error.message}`);
    process.exitCode = 1;
  }
}
