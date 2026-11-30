#!/usr/bin/env node
/**
 * 一键启动器：双击入口与全部发布命令的统一实现（菜单 1～6）。
 *
 * 进程角色：launcher。调用方是 `muvka.cmd` / `muvka.command`（双击）或
 * `node scripts/muvka.mjs <command>`；`pnpm desktop` 走 `start-desktop`，
 * `pnpm desktop:prepare` 走 electron-runtime 的准备入口。
 * 数据通道：本模块 → `runtime-host.mjs`（运行实例与本地服务）、`electron-runtime.mjs`
 * （固定 Electron 的校验与首次准备）、`document-merge.mjs`（文档冲突合并）、git/gh 子进程。
 * 边界：启动与拉取永不安装或修复依赖（安装只在菜单 1 与 `prepareWorkspaceDependencies`），
 * 启动也永不下载运行时；冲突自动合并只覆盖托管 Markdown 文档。
 * 提交与合并的完整步骤（保护本地改动 → rebase → 校验 → PR → 合并 → 清理）见
 * docs/DEVELOPMENT.md 的 Cross-machine workflow，本文件只标注分支判断与安全约束。
 * 平台差异：Windows 上命令 shim 走 `cmd /d /s /c`，杀进程树用 `taskkill /T /F`，`next` 类
 * `.cmd` 需要 shell；macOS/Linux 直接执行、按进程组发信号，退出清理额外挂 SIGHUP。
 * 被 `scripts/muvka.test.mjs`、`scripts/runtime-dependency-policy.test.mjs` 等按源码文本
 * 扫描：启动路径不得出现安装/下载/更新入口，函数名与关键调用串保持原样。
 */
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, win32 } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { isManagedDocumentPath, mergeDocuments } from "./document-merge.mjs";
import {
  electronLayout,
  prepareElectronOnce,
  requirePreparedElectron,
} from "./electron-runtime.mjs";
import { runInstallProcess } from "./install-process.mjs";
import { normalizeTrackedTextFileLineEndings } from "./repository-policy.mjs";
import {
  acquireRuntimeInstance,
  findReusableRuntime,
  resolveRuntimeLayout,
  startRuntime,
  stopRuntime,
} from "./runtime-host.mjs";
import { bumpPackageVersions } from "./version.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromWeb = createRequire(join(ROOT_DIR, "apps", "web", "package.json"));
/** 默认端口，可用 `MUVKA_PORT` 覆盖；运行实例的端口预留见 runtime-host。 */
const DEFAULT_PORT = process.env.MUVKA_PORT ?? "4520";
/** better-sqlite3 预编译二进制的下载镜像（npm 源以外单独指定）。 */
const SQLITE_PREBUILD_MIRROR = "https://npmmirror.com/mirrors/better-sqlite3";
/** 依赖缓存准备的镜像顺序：先官方源，失败再依次试国内镜像（只在 fetch 阶段重试）。 */
const INSTALL_REGISTRIES = [
  {
    name: "npmjs",
    registry: "https://registry.npmjs.org/",
  },
  {
    name: "aliyun",
    registry: "https://registry.npmmirror.com/",
  },
  {
    name: "tsinghua",
    registry: "https://mirrors.tuna.tsinghua.edu.cn/npm/",
  },
  {
    name: "tencent",
    registry: "https://mirrors.cloud.tencent.com/npm/",
  },
];

/** 菜单项：`[按键, 中文标签, 处理函数]`；退出项的处理函数为 null。 */
const MENU = [
  ["1", "安装或修复依赖", installWorkspace],
  ["2", "启动 Web 应用", startWeb],
  ["3", "启动桌面应用（固定 Electron）", startDesktop],
  ["4", "拉取最新 main", pullLatestMain],
  ["5", "提交当前工作到 main（仅维护者）", submitAndMergePr],
  ["6", "执行集成/发布（仅维护者）", releaseVersion],
  ["7", "退出", null],
];

/** 打印一键菜单；`--menu-text` 也复用它输出标签（launcher 契约测试按这些标签断言）。 */
function printMenu() {
  console.log("幕咔（Muvka）");
  console.log("");
  for (const [key, label] of MENU) {
    console.log(`${key}. ${label}`);
  }
}

/** 打印命令与选项说明；`--help` / `-h` 与未知命令都走它。 */
function usage() {
  console.log(`Usage: node scripts/muvka.mjs [command]

Commands:
  menu                 Show the interactive double-click menu
  install              Install dependencies, refresh DB migrations, build
  start-web            Start the Web app at http://localhost:${DEFAULT_PORT}
  start-desktop        Open the desktop app: pinned Electron window, falling back to
                       the lightweight shell (system browser) when Electron is not prepared
  start-web-desktop    Force the lightweight shell: runtime host + system browser
  desktop:prepare      Install the pinned Electron runtime (first installation only)
  pull-main            Safely align local main with origin/main
  branch [topic]       Create a short-lived work branch from origin/main
  submit-merge [msg]   Commit, rebase latest origin/main, validate, PR, merge (maintainers only)
                       If a rebase was just resolved, the same command resumes
  release <tag>        Validate latest main and push a version tag (maintainers only)

Options:
  --menu-text          Print menu labels for launcher contract tests
  --help, -h           Show this help
`);
}

/**
 * 同步执行一条命令并返回结果。
 *
 * 默认继承 stdio（安装/构建的进度直接透传）；`capture` 为真时改成管道并把 stdout 带回来。
 * 环境里始终注入 `COREPACK_ENABLE_NETWORK: "0"`——Corepack 不许在启动流程里隐式联网。
 * 命令起不来、或退出码非零且未设 `allowFailure` 时抛错；`allowFailure` 用于「非零是正常情况」
 * 的探测（例如判断是否有暂存内容）。cwd 缺省为仓库根目录。
 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT_DIR,
    env: { ...(options.env ?? process.env), COREPACK_ENABLE_NETWORK: "0" },
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: options.shell ?? false,
    encoding: "utf8",
  });

  if (result.error) {
    throw new Error(`${command} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`Command failed: ${[command, ...args].join(" ")}`);
  }
  return result;
}

/** `run` 的简写：要 stdout 文本（已裁剪首尾空白），失败照旧抛错。 */
function capture(command, args) {
  return run(command, args, { capture: true }).stdout.trim();
}

/**
 * 探测命令是否可用：静默执行 `--version`，10 秒超时；返回「起得来且退出码为 0」。
 * `options.shell` 用于 Windows 上的命令 shim。
 */
function commandWorks(command, args = ["--version"], options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT_DIR,
    env: { ...(options.env ?? process.env), COREPACK_ENABLE_NETWORK: "0" },
    stdio: "ignore",
    shell: options.shell ?? false,
    timeout: 10_000,
  });
  return !result.error && result.status === 0;
}

/** 命令不可用就抛错；`hint` 是给用户看的安装建议，会拼进错误信息。 */
function requireCommand(command, hint) {
  if (!commandWorks(command)) {
    throw new Error(`${command} is required. ${hint}`);
  }
}

/**
 * 按平台给出执行某条命令的候选方式。
 *
 * Windows 上 pnpm/gh 常只提供 `.cmd` 命令 shim，必须经 `ComSpec`（默认 `cmd.exe`）
 * 用 `/d /s /c` 执行；其他平台直接执行。`shell: false` 是刻意的：参数由本模块自己拼，
 * 不交给 shell 再解析一遍。这是「已分别考虑 Windows/macOS」的分叉点。
 */
function commandCandidates(command, platform = process.platform, env = process.env) {
  return platform === "win32"
    ? [
        {
          command: env.ComSpec || "cmd.exe",
          argsPrefix: ["/d", "/s", "/c", command],
          shell: false,
        },
      ]
    : [{ command, argsPrefix: [], shell: false }];
}

/** Windows 上 gh 常见安装位置：环境变量前缀 + 相对路径（`gh.exe`）。 */
const WINDOWS_GH_INSTALL_PATHS = [
  ["ProgramFiles", "GitHub CLI", "gh.exe"],
  ["ProgramW6432", "GitHub CLI", "gh.exe"],
  ["LOCALAPPDATA", "Programs", "GitHub CLI", "gh.exe"],
];

/**
 * 返回 gh 的候选启动方式，顺序即优先级。
 *
 * Windows：PATH 上的 `gh` → `cmd /c gh`（命令 shim）→ `MUVKA_GH_PATH` 显式路径 →
 * 三个标准安装目录。非 Windows 只有 PATH 上的 `gh`。`MUVKA_GH_PATH` 排在后两个之前，
 * 因为它是用户明确指定的路径。
 */
function ghCommandCandidates(platform = process.platform, env = process.env) {
  if (platform !== "win32") return [{ command: "gh", argsPrefix: [], shell: false }];

  const candidates = [
    { command: "gh", argsPrefix: [], shell: false },
    {
      command: env.ComSpec || "cmd.exe",
      argsPrefix: ["/d", "/s", "/c", "gh"],
      shell: false,
    },
  ];
  if (env.MUVKA_GH_PATH?.trim()) {
    candidates.push({ command: env.MUVKA_GH_PATH.trim(), argsPrefix: [], shell: false });
  }
  for (const [envKey, ...pathParts] of WINDOWS_GH_INSTALL_PATHS) {
    if (env[envKey])
      candidates.push({
        command: win32.join(env[envKey], ...pathParts),
        argsPrefix: [],
        shell: false,
      });
  }
  return candidates;
}

/**
 * 解析出可用的 gh 调用方式，返回 `[command, args, { shell }]`。
 *
 * 逐个探测 {@link ghCommandCandidates} 的候选；全部不可用时抛错，并提示安装地址或
 * `MUVKA_GH_PATH`。`commandWorks` 可注入，测试靠它模拟各平台环境。
 */
export function resolveGhCommand(
  args,
  { platform = process.platform, env = process.env, commandWorks: works = commandWorks } = {},
) {
  for (const candidate of ghCommandCandidates(platform, env)) {
    if (
      works(candidate.command, [...candidate.argsPrefix, "--version"], {
        shell: candidate.shell,
        env,
      })
    ) {
      return [candidate.command, [...candidate.argsPrefix, ...args], { shell: candidate.shell }];
    }
  }
  throw new Error(
    "GitHub CLI (gh) is required. Install it from https://cli.github.com/ or set MUVKA_GH_PATH to gh.exe.",
  );
}

/**
 * 解析出可用的 pnpm 调用方式，返回 `[command, args, { shell }]`。
 *
 * 优先 `corepack pnpm`：仓库在 package.json 里声明了 packageManager 版本，交给 Corepack 读这条
 * 声明；否则更新的全局 pnpm 可能在启动时重建 node_modules，让 Web 运行时丢掉 Next 可执行文件。
 * 两条都不可用时抛错并提示先用 Corepack 准备固定版本——启动流程不会下载 pnpm。
 */
export function resolvePnpmCommand(
  args,
  { platform = process.platform, env = process.env, commandWorks: works = commandWorks } = {},
) {
  // 先试 Corepack：让 package.json 的 packageManager 声明决定 pnpm 版本。
  for (const candidate of commandCandidates("corepack", platform, env)) {
    if (
      works(candidate.command, [...candidate.argsPrefix, "pnpm", "--version"], {
        shell: candidate.shell,
      })
    ) {
      return [
        candidate.command,
        [...candidate.argsPrefix, "pnpm", ...args],
        { shell: candidate.shell },
      ];
    }
  }
  for (const candidate of commandCandidates("pnpm", platform, env)) {
    if (
      works(candidate.command, [...candidate.argsPrefix, "--version"], { shell: candidate.shell })
    ) {
      return [candidate.command, [...candidate.argsPrefix, ...args], { shell: candidate.shell }];
    }
  }
  throw new Error(
    "pnpm is required. Explicitly prepare pnpm@10.34.5 with Corepack first; startup will not download it.",
  );
}

/** 解析 pnpm 命令并同步执行（stdio 继承）；仅用于安装、生成与构建类命令。 */
function pnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  run(command, commandArgs, options);
}

/**
 * 在给定镜像上组装安装环境：注入 `npm_config_registry` 与 better-sqlite3 预编译镜像地址。
 * 返回新对象，不改进程环境；`baseEnv` 供测试注入。
 */
export function registryEnv(registry = INSTALL_REGISTRIES[0], baseEnv = process.env) {
  return {
    ...baseEnv,
    npm_config_registry: registry.registry,
    npm_config_better_sqlite3_binary_host_mirror: SQLITE_PREBUILD_MIRROR,
  };
}

/** 网络类失败的错误码；镜像切换只在命中这些码时发生。 */
const REGISTRY_NETWORK_ERROR =
  /\b(ETIMEDOUT|ERR_SOCKET_TIMEOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|EACCES)\b/i;
/** 失败输出里必须同时出现 registry/镜像 URL，才算「网络问题」。 */
const REGISTRY_URL = /https?:\/\/[^\s]+(?:registry|npm|mirror)[^\s]*/i;

/**
 * 判断一次安装失败是不是网络/镜像问题：输出里同时出现网络错误码与 registry URL 才算。
 * 锁文件过期这类错误不算，避免在配置错误时反复切源。
 */
export function isRegistryNetworkFailure(result) {
  const text = [result?.stdout, result?.stderr, result?.error?.message].filter(Boolean).join("\n");
  return REGISTRY_NETWORK_ERROR.test(text) && REGISTRY_URL.test(text);
}

/**
 * 给 `install` 参数补齐默认项并去重：冻结锁文件、跳过生命周期脚本、离线、不交互确认清空
 * node_modules。非 install 的子命令原样返回。
 * 含强制/解锁类开关（force、no-frozen、ignore-scripts=false）直接抛错——这几个开关
 * 等于放弃可复现安装，被永久禁用。
 */
export function pnpmArgsWithInstallDefaults(args) {
  if (args[0] !== "install") return args;
  if (args.some((arg) => /force|no-frozen|ignore-scripts=false/.test(arg))) {
    throw new Error("Automatic force repair or unlocked installation is not allowed");
  }
  return [
    ...new Set([
      ...args,
      "--frozen-lockfile",
      "--ignore-scripts",
      "--offline",
      "--config.confirmModulesPurge=false",
    ]),
  ];
}

/**
 * 规划 SQLite 预编译的下载命令：用当前 Node 执行 better-sqlite3 包内的 prebuild-install，
 * cwd 指到包目录。
 *
 * 模块解析走 `apps/web` 的 package.json（依赖装在那里），`resolveModule` 供测试注入。
 * 返回 `{ command, args, cwd }`，不执行。
 */
export function sqlitePrebuildCommand({ resolveModule = requireFromWeb.resolve } = {}) {
  const packageDir = dirname(resolveModule("better-sqlite3/package.json"));
  return {
    command: process.execPath,
    args: [resolveModule("prebuild-install/bin.js", { paths: [packageDir] }), "--verbose"],
    cwd: packageDir,
  };
}

/**
 * 准备 better-sqlite3 的原生模块，只在缺失时下载。
 *
 * 幂等：先探针，能加载就什么都不做。下载成功后再探一次针——装上了但加载不了同样算失败，
 * 因为服务端 Node 用不了它。
 * 失败语义：下载失败、超时、取消或二次探针失败都抛错；不做强制重装，也不退回本地 C++ 编译。
 */
export async function installSqlitePrebuild({
  probe = () =>
    spawnSync(process.execPath, ["-e", "require('better-sqlite3')(':memory:').close()"], {
      cwd: join(ROOT_DIR, "apps", "web"),
      encoding: "utf8",
      timeout: 10_000,
    }),
  planCommand = sqlitePrebuildCommand,
  runCommand = runInstallProcess,
} = {}) {
  if (probe().status === 0) return;
  const plan = planCommand();
  const result = await runCommand(plan.command, plan.args, {
    cwd: plan.cwd,
    env: registryEnv(),
  });
  if (result.status !== 0 || result.error || result.timedOut || result.cancelled) {
    throw new Error(
      `Database prebuild preparation failed: ${result.error?.message ?? result.stderr ?? "cancelled"}. No forced reinstall or local C++ build will be attempted.`,
    );
  }
  if (probe().status !== 0) {
    throw new Error(
      "Database prebuild cannot load under the service Node runtime. No forced reinstall will run.",
    );
  }
}

/** 构建产物与运行时依赖都在才算「有可用的生产构建」（缺任一项都当作没有）。 */
export function hasRuntimeWebBuild({ rootDir = ROOT_DIR } = {}) {
  return hasRuntimeWebBuildMarker({ rootDir }) && hasRuntimeWebDependency({ rootDir });
}

/**
 * 判断现有生产构建能否直接复用（新鲜度）。
 *
 * 有 `muvka-build.json` 时：标记版本必须是 1；能读到 Git 身份就比 HEAD，HEAD 相同且两侧
 * 都干净才算可复用；工作区脏（构建时脏、现在脏或都脏）时改按源码 mtime 判断。
 * 没有标记文件时只有一种情况可复用：没有 `.git` 且没有源码树（随包发出的便携运行时，
 * 它本来就无从重建）。
 */
export function hasCurrentRuntimeWebBuild({ rootDir = ROOT_DIR } = {}) {
  if (!hasRuntimeWebBuild({ rootDir })) return false;

  const metadataPath = join(rootDir, "apps", "web", ".next", "muvka-build.json");
  if (!existsSync(metadataPath))
    return !existsSync(join(rootDir, ".git")) && !hasWebSourceTree({ rootDir });

  let metadata;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch {
    return false;
  }

  if (metadata?.version !== 1) return false;

  const gitState = currentGitBuildState(rootDir);
  if (!gitState) return hasCurrentBuildByMtime({ rootDir, metadata });

  if (metadata.gitHead !== gitState.head) return false;
  if (metadata.workingTree === "clean" && gitState.workingTree === "clean") return true;
  // 脏工作区（构建时脏、现在脏或两处都脏）不能只看 HEAD：两次「脏」可能是完全不同的改动。
  // 改按时间戳判断，与没有 Git 身份的树一致；否则每次启动都重建，重建期间的任意 Windows
  // 文件占用都会变成一次启动失败。
  return hasCurrentBuildByMtime({ rootDir, metadata });
}

/**
 * `apps/web/src` 只存在于源码树里：`scripts/package-portable.mjs` 打包时会剥掉它，并且拒绝
 * 发布仍带该目录的运行时。所以用它（而不是 `.git`）区分「还能改代码、重建会跟上」的源码树
 * 与「没有源码可重建」的随包运行时。
 */
function hasWebSourceTree({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", "src"));
}

// 每次启动遍历所有构建输入很便宜（几千个文件、几十毫秒），也不需要维护文件清单——清单
// 一旦漏掉新加的 workspace 包或配置文件就会静默失效。下面三类目录刻意剪掉：
//   1. 构建自己的输出——`.next`/`.next-dev`/`dist`/`build`/`.turbo`/`out`，写它们不等于改源码；
//   2. 不参与 Web 构建的仓库目录——`docs`（纯 Markdown）、`release`（打包产物）；
//   3. 本地临时数据与工具目录——`.gitignore` 里标成「非产品一部分 / 本地数据」的那些。
// 第 3 类里 `.tmp` 最要紧：`prepareWorkspaceDependencies` 会往里写 `dependency-fetch-*`，
// 审计脚本也把日志落在那里；`.workbuddy-ai` 存的是助手的工作区记忆。
//
// 漏掉第 2、3 类的代价很具体：写一份复盘、写一条助手记忆、跑一次依赖修复，都会让下次双击
// 在启动前整包重建（`next build` 在本仓库实测约 60 秒，加依赖链编译整段 1.5–2 分钟），
// 而 Web 产物其实一点没变。判断依据可验证：这些路径没有源码 import，也不在 tsconfig/next
// 配置的 include 里。取舍：这里按目录名（basename）匹配，会波及任意深度的同名子目录——
// 已确认 `apps/**`、`packages/**` 下没有会被误伤的同名源码目录（`outputs` 只出现在 `.next` 内，
// `apps/web/.tmp` 是本地抓包日志）。
const BUILD_INPUT_IGNORED_DIRS = new Set([
  ".agents",
  ".cache",
  ".claude",
  ".codex",
  ".codex-bin",
  ".codex-manual-cache",
  ".git",
  ".muvka",
  ".markgate",
  ".next",
  ".next-dev",
  // 运行实例存活时 validate/打包的构建会改道写这里，
  // 它的 mtime 比构建标记新是常态，不算源码变化。
  ".next-verify",
  ".pnpm-store",
  ".pptx-workspace",
  ".qoder",
  ".tmp",
  ".tmp-visual-check",
  ".turbo",
  ".workbuddy",
  ".workbuddy-ai",
  ".worktrees",
  ".zcode",
  "audit",
  "build",
  "coverage",
  "dist",
  "docs",
  "logs",
  "node_modules",
  "out",
  "outputs",
  "playwright-report",
  "release",
  "temp",
  "test-results",
  "tmp",
]);

/**
 * 返回构建输入里最新的修改时间（`{ mtimeMs, path }`）；树里没有任何构建输入时返回 `null`。
 *
 * 目录符号链接会被跳过（`Dirent.isDirectory()` 对符号链接为 false），避免链接回环把遍历卡住；
 * 读不到的条目按不存在处理，而不是让启动失败。`maxDepth` 限制递归深度（默认 16 层）。
 */
export function newestBuildInputMtimeMs({ rootDir = ROOT_DIR, maxDepth = 16 } = {}) {
  let newest = null;
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (BUILD_INPUT_IGNORED_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      let mtimeMs;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (newest === null || mtimeMs > newest.mtimeMs) newest = { mtimeMs, path };
    }
  };
  visit(rootDir, 0);
  return newest;
}

/**
 * Git 无法归纳的树按时间戳判断新鲜度：完全没有 `.git` 的树（解压出来的副本），或工作区是脏的树
 * ——记录里的「脏」与现在的「脏」可能是完全不同的改动，HEAD 单独证明不了什么。
 * 曾用「信任构建产物」兜底，结果便携运行时能用，但每次改源码后仍继续服务旧包；现在改为比时间：
 * 有源码树时，只有没有任何构建输入比记录时间新才算最新；读不到时间戳就无法证明新鲜，按需要重建。
 */
function hasCurrentBuildByMtime({ rootDir, metadata }) {
  if (!hasWebSourceTree({ rootDir })) return true;
  const builtAtMs = Date.parse(metadata?.builtAt ?? "");
  if (!Number.isFinite(builtAtMs)) return false;
  const newest = newestBuildInputMtimeMs({ rootDir });
  return newest === null ? false : newest.mtimeMs <= builtAtMs;
}

/** 采集当前 HEAD 与工作区状态；任一 Git 命令失败返回 `null`（调用方转按源码时间判断）。 */
function currentGitBuildState(rootDir) {
  const head = gitOutput(rootDir, ["rev-parse", "HEAD"]);
  const status = gitOutput(rootDir, ["status", "--porcelain", "--untracked-files=all"]);
  if (head === null || status === null) return null;
  return { head, workingTree: status ? "dirty" : "clean" };
}

/** 执行一条 Git 命令并返回裁剪后的 stdout；stderr 丢弃，命令失败返回 `null`。 */
function gitOutput(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}

/** 只检查 `.next/BUILD_ID` 是否存在（构建产物标记），不看依赖是否齐。 */
function hasRuntimeWebBuildMarker({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", ".next", "BUILD_ID"));
}

/** 只检查 Web 的 next 可执行文件是否存在（运行时依赖标记）。 */
function hasRuntimeWebDependency({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin", "next"));
}

/**
 * Web 自身的生产构建参数；workspace 依赖由启动器先用 Turbo 准备。
 *
 * 必须连共享包一起编译，否则共享包改动后 Next 会复用到旧的 dist 声明，在类型检查阶段失败。
 */
export function runtimeWebBuildArgs() {
  return ["--filter", "@muvka/web", "build"];
}

/**
 * 确保启动前有一份可用的生产构建。
 *
 * 现有构建新鲜就直接复用（打印一行）；有产物但运行时依赖缺失时抛错，让用户显式走菜单 1
 * ——启动流程不修依赖；否则打印「缺失/过期」原因并同步跑一次构建（失败即抛错）。
 * `runBuild` 供测试注入。
 */
export function ensureRuntimeWebBuild({ rootDir = ROOT_DIR, runBuild = pnpm } = {}) {
  if (hasCurrentRuntimeWebBuild({ rootDir })) {
    console.log("Reusing the existing production Web build.");
    return;
  }
  if (hasRuntimeWebBuildMarker({ rootDir }) && !hasRuntimeWebDependency({ rootDir })) {
    throw new Error(
      "Production Web build exists, but the Web runtime dependency is incomplete. Choose option 1 to repair dependencies.",
    );
  }
  if (hasRuntimeWebBuildMarker({ rootDir })) {
    console.log("Production Web build is stale; rebuilding it before startup.");
  } else {
    console.log("Production Web build is missing; building it once before startup.");
  }
  // 只缓存传递依赖：Web 的新鲜度由上面的判断负责，不能恢复其他 HEAD 的 Web 元数据。
  // Turbo 同时保持依赖拓扑顺序，shared/db 等改动仍会先构建出最新 dist。
  runBuild(["exec", "turbo", "run", "build", "--filter=@muvka/web...", "--filter=!@muvka/web"]);
  runBuild(runtimeWebBuildArgs());
}

/**
 * 在镜像列表上重试依赖缓存准备（只允许 `fetch`）。
 *
 * 每个源 120 秒上限，超时后换下一个源；超时本身不算「网络错误」，故意继续试下一个。
 * 取消、进程启动错误、以及非网络类失败（例如锁文件过期）直接抛出，不做无谓切换。
 * 全部源都失败时抛最后一个错误；`log` 会打印正在尝试的源名。
 */
export async function pnpmWithRegistryFallback(
  args,
  {
    cwd = ROOT_DIR,
    label = "Prepare dependency cache",
    registries = INSTALL_REGISTRIES,
    log = console.log,
    resolveCommand = resolvePnpmCommand,
    runCommand = runInstallProcess,
    echoOutput = true,
    signal,
  } = {},
) {
  if (args[0] !== "fetch") throw new Error("Mirror retries are restricted to cache preparation");
  let lastError;
  for (const registry of registries) {
    const env = {
      ...registryEnv(registry),
      COREPACK_ENABLE_NETWORK: "0",
      npm_config_ignore_scripts: "true",
    };
    const [command, commandArgs, options] = resolveCommand(args, { env });
    log(`${label}: trying ${registry.name} (120 second limit)`);
    const result = await runCommand(command, commandArgs, {
      ...options,
      cwd,
      env,
      echoOutput,
      signal,
      timeoutMs: 120_000,
    });
    if (result.error || result.cancelled)
      throw result.error ?? new Error("Dependency preparation cancelled");
    if (result.status === 0 && !result.timedOut) return;
    lastError = new Error(
      `${label} failed with ${registry.name}: ${result.timedOut ? "download deadline exceeded" : result.stderr}`,
    );
    if (!result.timedOut && !isRegistryNetworkFailure(result)) throw lastError;
  }
  throw lastError ?? new Error("No dependency source configured");
}

/**
 * 准备 workspace 依赖：先在隔离目录里 fetch 缓存，再在仓库根做一次冻结离线安装。
 *
 * 为什么要在临时目录里 fetch：pnpm fetch 可能写虚拟 store，下载失败时不能碰到线上
 * node_modules。临时目录建在 `.tmp` 下（同一卷），用完即删。
 * 失败语义：fetch 或 install 任一失败都抛错，绝不退回强制重装；安装命令带 120 秒上限。
 */
export async function prepareWorkspaceDependencies({
  rootDir = ROOT_DIR,
  fetchDependencies = pnpmWithRegistryFallback,
  resolveCommand = resolvePnpmCommand,
  runCommand = runInstallProcess,
} = {}) {
  // 在同卷的一次性目录里 fetch 缓存；下载失败时线上 node_modules 一点都不会动。
  const tempRoot = join(rootDir, ".tmp");
  mkdirSync(tempRoot, { recursive: true });
  const staging = mkdtempSync(join(tempRoot, "dependency-fetch-"));
  // 防御 mkdtemp 前缀被篡改（或 rootDir 异常）导致临时目录跑到别处。
  if (dirname(staging) !== tempRoot) throw new Error("Invalid dependency staging directory");
  try {
    for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) {
      const source = join(rootDir, name);
      if (existsSync(source)) copyFileSync(source, join(staging, name));
    }
    await fetchDependencies(["fetch", "--frozen-lockfile", "--ignore-scripts"], { cwd: staging });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const args = pnpmArgsWithInstallDefaults(["install"]);
  const [command, commandArgs, options] = resolveCommand(args);
  const result = await runCommand(command, commandArgs, {
    ...options,
    cwd: rootDir,
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0" },
    timeoutMs: 120_000,
  });
  if (result.status !== 0 || result.error || result.timedOut || result.cancelled) {
    throw new Error(
      `Offline dependency installation failed; no force repair will run. ${result.error?.message ?? result.stderr ?? ""}`,
    );
  }
}

/** 启动 pnpm 并返回 child（stdio 继承）；停止信号由调用方按平台处理整棵进程树。 */
function spawnPnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  return spawn(command, commandArgs, {
    ...pnpmSpawnOptions({ shell: options.shell }),
    cwd: ROOT_DIR,
  });
}

/**
 * 结束整棵子进程树。
 *
 * 平台差异（已分别考虑）：Windows 用 `taskkill /PID <pid> /T /F`，允许失败——进程可能已经退出；
 * macOS/Linux 对负 PID 发 `SIGTERM`（需要 spawn 时 `detached` 建的进程组），失败再退回
 * `child.kill()`。已经结束或没有 PID 时直接返回；`child.killed` 为真也不重复杀。
 */
export function terminateProcessTree(
  child,
  { platform = process.platform, runCommand = run, killProcess = process.kill } = {},
) {
  if (!child || child.killed || !child.pid) return;
  if (platform === "win32") {
    runCommand("taskkill", ["/PID", String(child.pid), "/T", "/F"], { allowFailure: true });
    return;
  }
  try {
    killProcess(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}

/**
 * pnpm 子进程的 spawn 选项：stdio 继承，非 Windows 建独立进程组（detached）。
 *
 * Windows 保持附着，因为那里没有进程组信号，整树清理交给 `taskkill /T`；
 * 非 Windows 必须 detached 才能用负 PID 一次结束整棵树。
 */
export function pnpmSpawnOptions({
  platform = process.platform,
  shell = false,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  return {
    cwd,
    env,
    stdio: "inherit",
    shell,
    detached: platform !== "win32",
  };
}

/**
 * 注册 shell 退出清理：SIGINT、SIGTERM 各一次，非 Windows 另加 SIGHUP（关终端）。
 *
 * 用 `once` 且返回移除函数，避免同一清理重复注册或在正常结束后仍挂监听。
 * 平台差异：Windows 收不到 SIGHUP，所以不注册。
 */
export function installShellExitCleanup(
  cleanup,
  { platform = process.platform, processLike = process } = {},
) {
  processLike.once("SIGINT", cleanup);
  processLike.once("SIGTERM", cleanup);
  if (platform !== "win32") {
    processLike.once("SIGHUP", cleanup);
  }
  return () => {
    processLike.removeListener("SIGINT", cleanup);
    processLike.removeListener("SIGTERM", cleanup);
    if (platform !== "win32") processLike.removeListener("SIGHUP", cleanup);
  };
}

/** 执行 git 子进程；参数与选项语义同 {@link run}（默认继承 stdio）。 */
function git(args, options) {
  return run("git", args, options);
}

/** 解析 gh 命令后执行；`options` 可覆盖 run 的默认行为（例如 capture）。 */
function gh(args, options) {
  const [command, commandArgs, commandOptions] = resolveGhCommand(args);
  return run(command, commandArgs, { ...commandOptions, ...options });
}

/** 校验 git 与 gh 都可用且 gh 已登录；`gh auth status` 走捕获，避免把登录信息打到菜单上。 */
function ensureGitAndGh() {
  requireCommand("git", "Install Git.");
  resolveGhCommand(["auth", "status"]);
  gh(["auth", "status"], { capture: true });
}

/**
 * 维护者闸门的纯判定：入参是 `gh repo view --json viewerPermission,isFork` 的解析结果或 null。
 * 返回 null 表示放行，否则返回一句英文原因。读不到权限（info 为空）按「失败即拒绝」处理。
 */
export function maintainerAccessProblem(info) {
  if (!info || typeof info !== "object") {
    return "Could not determine your permission on this repository.";
  }
  if (info.isFork === true) return "This checkout's origin is a fork.";
  if (!["WRITE", "MAINTAIN", "ADMIN"].includes(info.viewerPermission)) {
    return `Your permission on this repository is ${info.viewerPermission || "unknown"}; write access is required.`;
  }
  return null;
}

/**
 * submit-merge 与 release 会 push、开 PR、合并、推标签，只属于维护者；
 * 贡献者的 origin 是自己的 fork，必须在任何副作用之前得到清晰提示。
 */
export function ensureMaintainerAccess(ghCommand = gh) {
  const result = ghCommand(["repo", "view", "--json", "viewerPermission,isFork"], {
    capture: true,
    allowFailure: true,
  });
  let info = null;
  if (result?.status === 0) {
    try {
      info = JSON.parse(result.stdout);
    } catch {
      info = null;
    }
  }
  const problem = maintainerAccessProblem(info);
  if (problem) {
    throw new Error(
      `${problem} This command is for maintainers. Contributors: push a branch to your fork and open a pull request — see CONTRIBUTING.md.`,
    );
  }
}

/** 只检查依赖是否齐（node_modules 与 Web 运行时的 next），不安装、不修复。 */
function ensureDependencies() {
  if (!existsSync(resolve(ROOT_DIR, "node_modules"))) {
    throw new Error("Dependencies are missing. Choose option 1 first.");
  }
  if (!hasRuntimeWebDependency()) {
    throw new Error(
      "Web runtime dependencies are incomplete. Choose option 1 to repair dependencies.",
    );
  }
}

/** 当前分支名；detached HEAD 时返回空串（调用方据此报错）。 */
function currentBranch() {
  return capture("git", ["branch", "--show-current"]);
}

/** 本地记录的 `origin/main` SHA；只反映最近一次 fetch 的结果。 */
function originMainSha() {
  return capture("git", ["rev-parse", "origin/main"]);
}

/** 工作区是否有改动（含未跟踪文件的简写状态输出是否为空）。 */
function hasWorkingTreeChanges() {
  return capture("git", ["status", "--porcelain"]).length > 0;
}

/**
 * 暂存整个仓库的改动，但拒绝把明显的密钥与本地运行时文件（`.env*`、`*.pem`、密钥库、
 * SQLite 库文件）当成新文件顺手提交。
 *
 * 启动器允许替用户提交当前工作，所以「一把全加」之前必须挡住这类意外；命中就抛错并列出
 * 可疑路径，由用户显式暂存。`rootDir` 可注入，测试用临时仓库。
 */
export function stageWorkspaceChanges({ rootDir = ROOT_DIR } = {}) {
  const runGit = (args, options = {}) => run("git", args, { ...options, cwd: rootDir });
  const status = runGit(["status", "--porcelain=v1", "-z"], { capture: true }).stdout;
  const untracked = status
    .split("\0")
    .filter((entry) => entry.startsWith("?? "))
    .map((entry) => entry.slice(3));
  const suspicious = untracked.filter((path) =>
    /(^|[\\/])(?:\.env(?:\.[^\\/]*)?|[^\\/]*\.(?:pem|key|p12|pfx|sqlite|sqlite3|db))$/i.test(path),
  );
  if (suspicious.length > 0) {
    throw new Error(
      `Refusing to stage suspicious untracked files automatically: ${suspicious.join(", ")}. Stage them explicitly if they are intentional.`,
    );
  }
  runGit(["add", "--all", "--", "."]);
}

/**
 * 让本地 `main` 与 `origin/main` 一致，返回 `{ aligned, recoveryBranch }`。
 *
 * 本地没有领先提交时直接快进；一旦有本地独有提交，就先在该 tip 上建恢复分支
 * （名字含主机与时间戳，`recoveryBranch` 可指定），再硬重置 `main`——不会静默丢弃任何提交。
 * 调用前需已 `fetch`；本函数不做 fetch。
 */
export function alignMainWithOrigin({
  rootDir = ROOT_DIR,
  recoveryBranch,
  log = console.log,
} = {}) {
  const captureGit = (args) => run("git", args, { cwd: rootDir, capture: true }).stdout.trim();
  const runGit = (args) => run("git", args, { cwd: rootDir });
  const [aheadText] = captureGit([
    "rev-list",
    "--left-right",
    "--count",
    "main...origin/main",
  ]).split(/\s+/);
  const ahead = Number.parseInt(aheadText, 10);

  if (ahead === 0) {
    const before = captureGit(["rev-parse", "main"]);
    runGit(["merge", "--ff-only", "origin/main"]);
    return { aligned: before !== captureGit(["rev-parse", "main"]), recoveryBranch: null };
  }

  const localTip = captureGit(["rev-parse", "main"]);
  const branch =
    recoveryBranch ?? `work/${hostSlug()}-recovered-main-${timestamp()}-${localTip.slice(0, 8)}`;
  runGit(["branch", branch, "main"]);
  runGit(["reset", "--hard", "origin/main"]);
  log(`Local main commits were preserved on ${branch}; main now matches origin/main.`);
  return { aligned: true, recoveryBranch: branch };
}

/** 把字符串归一成可用于分支名的形式：小写、非字母数字折成连字符、去首尾与重复连字符。 */
function slug(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

/**
 * 主机标识，用于分支名与自动提交信息：依次取 `COMPUTERNAME`、`HOSTNAME`、git user.name，
 * 都没有就用 `local`；经 {@link slug} 归一后为空也退到 `local`。
 */
function hostSlug() {
  const host =
    process.env.COMPUTERNAME ??
    process.env.HOSTNAME ??
    run("git", ["config", "user.name"], { capture: true, allowFailure: true }).stdout.trim() ??
    "local";
  return slug(host) || "local";
}

/** 本地时间戳 `YYYYMMDD-HHmmss`，用于分支名与自动提交信息（本地时区，非 UTC）。 */
function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// 整个启动器共用一个经典事件模式的 readline 会话：两个问题之间到达的行（打字快、或管道/
// 自动化输入）先入队而不是丢弃。readline/promises 的 question() 会丢掉这些行，曾让菜单卡住。
let menuReadlineInstance = null;
const queuedMenuLines = [];
let menuLineWaiter = null;
/** 惰性创建并复用唯一的 readline 会话；`line` 事件有等待者就交付，否则入队。 */
function menuReadline() {
  if (!menuReadlineInstance) {
    menuReadlineInstance = createInterface({ input, output });
    menuReadlineInstance.on("line", (line) => {
      if (menuLineWaiter) {
        const resolve = menuLineWaiter;
        menuLineWaiter = null;
        resolve(line);
      } else {
        queuedMenuLines.push(line);
      }
    });
    menuReadlineInstance.on("close", () => {
      if (menuLineWaiter) {
        const resolve = menuLineWaiter;
        menuLineWaiter = null;
        resolve(null);
      }
    });
  }
  return menuReadlineInstance;
}

/**
 * 打印问题并取一行输入：优先取队列里的行，否则等下一个 `line` 事件。
 * stdin 关闭（解析为 null）时抛 `stdin_closed`，由菜单循环据此退出。
 */
async function ask(question) {
  menuReadline();
  output.write(question);
  const line =
    queuedMenuLines.length > 0
      ? queuedMenuLines.shift()
      : await new Promise((resolve) => {
          menuLineWaiter = resolve;
        });
  if (line === null) throw new Error("stdin_closed");
  return line.trim();
}

/** 询问提交说明，直接回车则采用给出的默认说明。 */
async function askCommitMessage(defaultMessage) {
  const message = await ask(`提交说明 [${defaultMessage}]: `);
  return message || defaultMessage;
}

/** 询问分支主题；可以留空（分支名里就只带主机与时间戳）。 */
async function askTopic() {
  const topic = await ask("分支主题（可留空）：");
  return topic;
}

/** 询问标签；CLI 参数与交互输入由 releaseVersion 统一按严格 vSemVer 校验。 */
async function askReleaseTag() {
  const tag = await ask("发布标签，例如 v0.1.1：");
  return tag;
}

/**
 * 菜单 1「安装或修复依赖」的完整流程。
 *
 * 顺序固定：准备依赖（隔离目录 fetch + 冻结离线安装）→ 确认 Web 运行时依赖齐 → 首次准备固定
 * Electron（全仓唯一的准备入口）→ 准备 SQLite 预编译 → 生成数据库迁移 → 构建全部包。
 * 任一步失败即抛错，不强制重装；构建失败要让用户看到（不吞异常）。
 */
async function installWorkspace() {
  requireCommand("node", "Install Node.js 22 or newer.");
  await prepareWorkspaceDependencies();
  if (!hasRuntimeWebDependency()) {
    throw new Error(
      "Web runtime dependency is incomplete after offline installation. Inspect the installation error; automatic force repair is disabled.",
    );
  }
  console.log("Preparing the pinned desktop runtime on its first installation only.");
  await prepareElectronOnce();
  await installSqlitePrebuild();
  pnpm(["--filter", "@muvka/db", "generate"]);
  pnpm(["build"]);
}

/**
 * 菜单 2「启动 Web 应用」：起浏览器壳。
 *
 * 检查依赖 → 复用或启动本地运行时（构建新鲜度由 {@link launchRuntime} 处理）→ 打开系统浏览器
 * → 打印访问地址；随后跟着运行实例的退出一起结束。不安装依赖、不修运行时。
 */
async function startWeb() {
  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  // 走生产服务器，未改动的构建不重建；需要热重载的开发者可以直接跑
  // `pnpm --filter @muvka/web dev`。
  const runtime = await launchRuntime();
  console.log(`Web app is ready at ${runtime.origin}`);
  openSystemBrowser(runtime.origin);
  if (!runtime.child) return;
  const cleanup = () => stopRuntime(runtime, "launcher_exit").finally(() => process.exit());
  installShellExitCleanup(cleanup);
  await new Promise((resolveDone) => runtime.child?.once("exit", resolveDone));
}

/**
 * 桌面壳路线（用户决定 2026-09-22，选项 B「并存」）：
 *   - 默认：固定 Electron 窗口（scripts/desktop-main.mjs）叠在 runtime-host 之上。
 *   - 回退：轻量壳——runtime-host + 系统浏览器——在没有准备好的 Electron 运行时，或用
 *     `start-web-desktop` 显式指定时使用。
 * 两条路共用同一个 runtime-host 后端；Electron 只是叠在上面的窗口壳，二者互补而非互斥实现。
 *
 * 菜单 3 永远只启动：Electron 没准备好就退到浏览器壳并提示 `pnpm desktop:prepare`，
 * 自己绝不安装或下载任何东西（见 electron-runtime 的首次准备边界）。
 */
async function startDesktop() {
  if (!isDesktopRuntimePrepared()) {
    console.log(
      "No prepared Electron runtime found; falling back to the lightweight shell (system browser).",
    );
    console.log("Run `pnpm desktop:prepare` to install the pinned Electron desktop window.");
    return startWebDesktop();
  }
  const executable = requirePreparedElectron();
  requireCommand("node", "Install Node.js 22.12 or newer.");
  ensureDependencies();
  // 这个 data root 已经有服务在跑就复用；此处重建会抹掉它的 `.next`（开两次必须无害）。
  const reusable = await findReusableRuntime(resolveRuntimeLayout({ root: ROOT_DIR }), {
    onWait: () => console.log(WAITING_FOR_OTHER_LAUNCH),
  });
  if (reusable) reportReuse(reusable, console.log);
  else ensureRuntimeWebBuild();
  // 注入独立 Node 的运行路径；清掉 ELECTRON_RUN_AS_NODE，让 Electron 以 GUI 形态启动。
  const env = { ...process.env, MUVKA_RUNTIME_NODE: process.execPath };
  Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
  const child = spawn(executable, [join(ROOT_DIR, "scripts", "desktop-main.mjs")], {
    cwd: ROOT_DIR,
    env,
    stdio: "inherit",
  });
  // 给桌面宿主正常的退出/断开路径，只停它自己的后端；宿主也会处理父进程 IPC 断开。
  const cleanup = () => child.kill("SIGTERM");
  const removeCleanup = installShellExitCleanup(cleanup);
  try {
    await new Promise((resolveDone, reject) => {
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolveDone() : reject(new Error(`Desktop exited with code ${code}`)),
      );
    });
  } finally {
    removeCleanup();
  }
}

/**
 * 并存回退用的只读检查：桌面运行时准备了没有？
 *
 * 只看 receipt 文件——不下载、不安装、不探针，保证菜单 3 保持「只启动」。receipt 在但运行时
 * 损坏时仍走 {@link requirePreparedElectron}，精确的失败诊断由它负责。
 */
function isDesktopRuntimePrepared() {
  try {
    const receipt = JSON.parse(readFileSync(electronLayout().receipt, "utf8"));
    return receipt?.status === "ready";
  } catch {
    return false;
  }
}

/**
 * 轻量桌面壳：启动 runtime host 并打开系统浏览器。
 * 这是 2026-09-22「并存」决定后保留的无 Electron 路径。
 */
async function startWebDesktop() {
  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  const runtime = await launchRuntime();
  openSystemBrowser(runtime.origin);
  if (!runtime.child) return;
  const cleanup = () => stopRuntime(runtime, "launcher_exit").finally(() => process.exit());
  installShellExitCleanup(cleanup);
  await new Promise((resolveDone) => runtime.child?.once("exit", resolveDone));
}

/** 等待另一个启动进程释放运行实例时的提示文案（多处复用，保持同一句话）。 */
const WAITING_FOR_OTHER_LAUNCH = "Another Muvka launch is starting; waiting to reuse it…";

/**
 * 打印「已在运行、直接复用」；实例版本较旧时补一句提示——要继续用上新版本得先停掉它。
 * `log` 供测试注入。
 */
function reportReuse(instance, log) {
  log(`Muvka is already running; reusing it at http://127.0.0.1:${instance.port}.`);
  if (instance.stale) {
    log(
      "The running service is an older version — stop it and launch again to pick up the update.",
    );
  }
}

/**
 * 启动本地运行时；开两次是幂等的。
 *
 * 这个 data root 已有活着且健康的服务就原样复用——不重建（重建会抹掉正在服务的 `.next`）、
 * 不报错。只有确实要新起服务时才确保构建存在，而且必须在申请运行实例锁之前完成，
 * 这样构建失败不会留下已占用的锁。
 */
export async function launchRuntime({
  ensureBuild = ensureRuntimeWebBuild,
  resolveLayout = resolveRuntimeLayout,
  findReusable = findReusableRuntime,
  acquireInstance = acquireRuntimeInstance,
  start = startRuntime,
  log = console.log,
} = {}) {
  const layout = resolveLayout({ root: ROOT_DIR });
  const reusable = await findReusable(layout, { onWait: () => log(WAITING_FOR_OTHER_LAUNCH) });
  if (reusable) {
    reportReuse(reusable, log);
    return start(layout, reusable);
  }
  // 浏览器壳跑 Next 的生产服务器：申请运行实例锁或让 Next 启动之前，先确保构建存在。
  ensureBuild();
  const instance = await acquireInstance(layout, {
    port: Number(DEFAULT_PORT),
    onWait: () => log(WAITING_FOR_OTHER_LAUNCH),
  });
  if (instance.kind === "reused") reportReuse(instance, log);
  return start(layout, instance);
}

/**
 * 用操作系统的默认浏览器打开 URL，并立即脱离（不让浏览器进程拖住启动器）。
 *
 * 平台差异：Windows 走 `cmd /d /s /c start "" <url>`（`start` 的第一个参数是窗口标题位）；
 * macOS 用 `open`；其余用 `xdg-open`。只接受 http/https URL，其他协议抛错。
 * `spawnImpl` 供测试注入。
 */
export function openSystemBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const parsed = new URL(url);
  if (!parsed.origin || !["http:", "https:"].includes(parsed.protocol))
    throw new Error("Browser URL must use http or https");
  if (platform === "win32")
    return spawnImpl("cmd", ["/d", "/s", "/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  if (platform === "darwin") return spawnImpl("open", [url], { detached: true, stdio: "ignore" });
  return spawnImpl("xdg-open", [url], { detached: true, stdio: "ignore" });
}

/**
 * 菜单 4「拉取最新 main」：把本地 main 对齐 origin/main。
 *
 * 本地有未提交改动时先在当前分支自动提交并归一化行尾，否则切分支会和工作区的半成品撞上；
 * 随后 fetch、切 main、由 {@link alignMainWithOrigin} 快进或在保留本地提交的前提下重置。
 * 之后按差异决定后续动作：锁文件变了只提示走菜单 1（不自动安装），只有 packages 变了才重建
 * workspace 包。`runPnpm` 供测试注入。
 */
export function pullLatestMain({ rootDir = ROOT_DIR, log = console.log, runPnpm = pnpm } = {}) {
  requireCommand("git", "Install Git.");
  const runGit = (args, options = {}) => run("git", args, { ...options, cwd: rootDir });
  const captureGit = (args) => runGit(args, { capture: true }).stdout.trim();

  // 本地改动不能挡住同步 main：先在当前检出的分支（功能分支或 main）上提交，再切走，
  // 这样远端对 main 的并发更新不会和没写完的本地工作撞在一起。
  if (captureGit(["status", "--porcelain"]).length > 0) {
    stageWorkspaceChanges({ rootDir });
    const normalized = normalizeTrackedTextFileLineEndings({ rootDir });
    if (normalized.length) {
      log(`Normalized repository line endings: ${normalized.length} file(s)`);
      stageWorkspaceChanges({ rootDir });
    }
    const hasStaged = runGit(["diff", "--cached", "--quiet"], { allowFailure: true }).status !== 0;
    if (hasStaged) {
      const message = `chore: autosave before pull-main (${hostSlug()} ${timestamp()})`;
      runGit(["commit", "-m", message]);
      log(`Uncommitted changes were auto-committed so pull-main can proceed safely: ${message}`);
    }
  }

  runGit(["fetch", "--prune", "origin"]);
  runGit(["switch", "main"]);
  const before = captureGit(["rev-parse", "HEAD"]);
  // 上面的自动提交若落在 main 上，alignMainWithOrigin 会先把这些本地独有提交挪到恢复分支
  // 再重置 main 到 origin/main——与其它本地 main 提交同样的安全网，autosave 的工作不会丢。
  alignMainWithOrigin({ rootDir, log });
  const after = captureGit(["rev-parse", "HEAD"]);

  const lockChanged =
    runGit(["diff", "--quiet", before, after, "--", "pnpm-lock.yaml"], {
      allowFailure: true,
    }).status !== 0;
  const packagesChanged =
    runGit(["diff", "--quiet", before, after, "--", "packages"], {
      allowFailure: true,
    }).status !== 0;

  if (lockChanged) {
    log(
      "Dependencies changed. Choose option 1 explicitly before starting; pull does not install or repair dependencies.",
    );
  } else if (packagesChanged) runPnpm(["--filter", "./packages/*", "build"]);
}

/**
 * 从 origin/main 建一条短期工作分支：要求工作区干净，fetch 后切到 main 并对齐，
 * 分支名是 `work/<主机>[-<主题>]-<时间戳>`；主题留空时省略中间段。
 */
async function createWorkBranch(topicArg) {
  requireCommand("git", "Install Git.");
  if (hasWorkingTreeChanges()) {
    throw new Error("You have uncommitted changes. Commit or stash them before creating a branch.");
  }

  git(["fetch", "--prune", "origin"]);
  git(["switch", "main"]);
  alignMainWithOrigin();

  const topic = topicArg ?? (await askTopic());
  const topicPart = topic ? `-${slug(topic)}` : "";
  const branch = `work/${hostSlug()}${topicPart}-${timestamp()}`;
  git(["switch", "-c", branch]);
  console.log(`Ready on ${branch}`);
}

/**
 * 提交/发布前的完整校验：依赖齐 → 行尾归一（仓库策略，改了会打印条数）→ lint → typecheck
 * → test → build。任一步非零退出都会抛错，不会继续往下走。
 */
function validateWorkspace({ forceBuild = false } = {}) {
  ensureDependencies();
  const normalized = normalizeTrackedTextFileLineEndings({ rootDir: ROOT_DIR });
  if (normalized.length) {
    console.log(`Normalized repository line endings: ${normalized.length} file(s)`);
  }
  pnpm(["lint"]);
  pnpm(["typecheck"]);
  pnpm(["test"]);
  pnpm(forceBuild ? ["build", "--force"] : ["build"]);
}

/**
 * 构造 rebase 冲突的报错并抛出：附上未解决路径清单与「继续 / 放弃」的具体命令，
 * 并明确本地提交仍在原分支、main 未被修改。
 */
function explainRebaseConflict(branch, conflicts = []) {
  const conflictList = conflicts.length
    ? `\n\nUnresolved source paths:\n${conflicts.map((path) => `  ${path}`).join("\n")}`
    : "";
  throw new Error(`Rebase stopped because ${branch} conflicts with the latest origin/main.

Your local work is preserved on ${branch}; main was not modified.

Resolve the conflicted files, then run:
  git add <resolved files>
  git rebase --continue

After the rebase finishes, choose option 5 again or run:
  node scripts/muvka.mjs submit-merge

To abandon this submit attempt and return to the pre-rebase branch state:
  git rebase --abort${conflictList}`);
}

/**
 * 返回给 git 的 `-c` 配置数组，把 `muvka-document` 合并驱动指向本仓的
 * `scripts/document-merge-driver.mjs`，参数用 Git 的 `%O %A %B %P` 占位符。
 *
 * 用 `process.execPath` 而不是裸 `node`，保证和当前启动器是同一个 Node；
 * `.gitattributes` 负责把托管 Markdown 绑到这个驱动名。
 */
export function documentMergeGitConfig() {
  const driverPath = resolve(dirname(fileURLToPath(import.meta.url)), "document-merge-driver.mjs");
  const driver = `"${process.execPath}" "${driverPath}" "%O" "%A" "%B" "%P"`;
  return [
    "-c",
    "merge.muvka-document.name=Muvka document merge",
    "-c",
    `merge.muvka-document.driver=${driver}`,
  ];
}

/**
 * 列出尚未合并（冲突）的文件路径。
 * 用 `-z` 输出以避免 Git 转义非 ASCII 路径，再按 NUL 切分。
 */
function unresolvedPaths(runGit) {
  const output = runGit(["diff", "--name-only", "--diff-filter=U", "-z"], {
    capture: true,
  }).stdout;
  return output.split("\0").filter(Boolean);
}

/**
 * 读 Git index 中某个 stage 的文件内容：1 是基线、2 是 main 侧、3 是待提交侧。
 * 该 stage 没有这个文件时返回 `null`（调用方据此判断「这一侧删除了」）。
 */
function readIndexStage(runGit, stage, path) {
  const result = runGit(["show", `:${stage}:${path}`], {
    capture: true,
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout : null;
}

/**
 * 就地解决一个托管文档的冲突：从 index 三个 stage 取三份内容，合并后写回工作区并 `git add`。
 *
 * 边界情况：main 与提交侧都没有该文件（两侧都删）时删除工作区文件并把条目移出 index；
 * 只有一侧有内容时直接用那一侧，不调用合并（没有三方可比）。
 * `path` 是仓库内逻辑路径，写盘时再拼到 `rootDir` 上得到宿主路径。
 */
function resolveDocumentPath(runGit, rootDir, path) {
  const base = readIndexStage(runGit, 1, path);
  const main = readIndexStage(runGit, 2, path);
  const submitted = readIndexStage(runGit, 3, path);
  const absolutePath = resolve(rootDir, path);
  if (main == null && submitted == null) {
    rmSync(absolutePath, { force: true });
    runGit(["rm", "--cached", "--ignore-unmatch", "--", path]);
    return;
  }
  const merged =
    main == null
      ? submitted
      : submitted == null
        ? main
        : mergeDocuments({ path, base: base ?? "", main, submitted });
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, merged, "utf8");
  runGit(["add", "--", path]);
}

/**
 * 把 `branch` rebase 到 origin/main，托管文档的冲突自动合并后继续。
 *
 * 循环直到 rebase 成功：每轮挑出托管文档冲突逐个就地解决并 `git add`，然后按是否有暂存内容
 * 决定 `--continue` 还是 `--skip`。只要还剩非文档冲突就抛错（附人工处理指引），不做猜测性处理。
 * `upstreamBase` 用于从「本地独有提交搬出来的分支」重放时指定旧基点。
 * 返回 `{ completed: true, mergedDocuments }`，列出自动合并过的文件。
 */
export function rebaseOntoOriginMain(
  branch,
  { rootDir = ROOT_DIR, log = console.log, upstreamBase } = {},
) {
  const runGit = (args, options = {}) => run("git", args, { ...options, cwd: rootDir });
  const config = documentMergeGitConfig();
  const mergedDocuments = new Set();
  const initialRebaseArgs = upstreamBase
    ? ["rebase", "--onto", "origin/main", upstreamBase, branch]
    : ["rebase", "origin/main"];
  let result = runGit([...config, ...initialRebaseArgs], { allowFailure: true });
  while (result.status !== 0) {
    const conflicts = unresolvedPaths(runGit);
    const documentConflicts = conflicts.filter(isManagedDocumentPath);
    for (const path of documentConflicts) {
      resolveDocumentPath(runGit, rootDir, path);
      mergedDocuments.add(path);
    }
    const remaining = unresolvedPaths(runGit);
    const sourceConflicts = remaining.filter((path) => !isManagedDocumentPath(path));
    if (sourceConflicts.length) explainRebaseConflict(branch, sourceConflicts);
    if (remaining.length) explainRebaseConflict(branch, remaining);
    if (!documentConflicts.length) explainRebaseConflict(branch, conflicts);

    log(`Automatically merged documents: ${documentConflicts.join(", ")}`);
    const staged = runGit(["diff", "--cached", "--quiet"], { allowFailure: true }).status !== 0;
    result = runGit(
      [...config, "-c", "core.editor=true", "rebase", staged ? "--continue" : "--skip"],
      { allowFailure: true },
    );
  }
  return { completed: true, mergedDocuments: [...mergedDocuments] };
}

/**
 * 提交当前工作：先暂存（走敏感文件守卫）并归一化行尾，有暂存内容才提交。
 *
 * 没有可提交内容但已经领先 origin/main 时也算通过（说明要提交的是既有提交）；
 * 两者都没有则抛错。说明优先用传入值，否则问用户，默认是「Work from <主机> <时间戳>」。
 */
async function commitPendingChanges(messageArg) {
  stageWorkspaceChanges();
  const normalized = normalizeTrackedTextFileLineEndings({ rootDir: ROOT_DIR });
  if (normalized.length) {
    console.log(`Normalized repository line endings: ${normalized.length} file(s)`);
    stageWorkspaceChanges();
  }
  if (run("git", ["diff", "--cached", "--quiet"], { allowFailure: true }).status === 0) {
    git(["fetch", "origin"]);
    const ahead = run("git", ["rev-list", "origin/main..HEAD"], {
      capture: true,
      allowFailure: true,
    }).stdout.trim();
    if (!ahead)
      throw new Error("Nothing to submit. No changes and no commits ahead of origin/main.");
    return;
  }

  const defaultMessage = `Work from ${hostSlug()} ${timestamp()}`;
  const message = messageArg ?? (await askCommitMessage(defaultMessage));
  git(["commit", "-m", withSkipCi(message)]);
}

/** 本仓不跑 CI：启动器造出的每个 commit、PR 标题与 squash 合并标题都必须带这个标记。 */
const SKIP_CI_TAG = "[skip ci]";

/** 版本提升提交的固定说明，用于识别「这是本流程自己造的提交」。 */
const VERSION_BUMP_SUBJECT = `chore: bump patch version ${SKIP_CI_TAG}`;
const NORMALIZE_SUBJECT = `chore: normalize line endings ${SKIP_CI_TAG}`;
/** 加标记前的旧写法：旧分支重试时仍要识别，否则会叠出第二个 bump 或把它当成用户提交。 */
const LEGACY_VERSION_BUMP_SUBJECT = "chore: bump patch version";

/** 启动器自造提交的主题，用来从 PR 标题候选里排除。 */
const LAUNCHER_SUBJECTS = new Set([
  VERSION_BUMP_SUBJECT,
  LEGACY_VERSION_BUMP_SUBJECT,
  NORMALIZE_SUBJECT,
  "chore: normalize line endings",
]);

/** 保证提交说明首行带 `[skip ci]`；多行说明只改首行，已带标记（不分大小写）则原样返回。 */
export function withSkipCi(message) {
  const [first, ...rest] = String(message).split("\n");
  if (/\[skip ci\]/i.test(first)) return message;
  return [`${first.trimEnd()} ${SKIP_CI_TAG}`, ...rest].join("\n");
}

/**
 * PR 标题 / squash 合并标题：取首个非启动器自造的提交主题并补 `[skip ci]`。
 * 分支上有多个提交时 `gh pr create --fill` 会退化成分支名，所以必须显式传标题。
 */
export function launcherPrTitle(subjects, branch) {
  const userSubject = subjects
    .map((subject) => subject.trim())
    .find((subject) => subject && !LAUNCHER_SUBJECTS.has(subject));
  return withSkipCi(userSubject ?? branch);
}

/**
 * 生成 patch 版本提升提交，返回 `{ previousVersion, nextVersion, commitSha? }`。
 *
 * 取代已退役的 Version 工作流：版本提升随 PR 一起走，不再由机器人提交直接推到 main。
 * `commitSha` 只在用真实 git 命令时返回（测试注入 `gitCommand` 时省略），
 * 供后续 {@link dropOwnVersionBumpCommit} 判断能否安全回退。
 */
export async function commitPatchVersionBump({
  gitCommand = git,
  bump = bumpPackageVersions,
  rootDir = ROOT_DIR,
  log = console.log,
} = {}) {
  const { previousVersion, nextVersion: version, files } = await bump({ bump: "patch", rootDir });
  gitCommand(["add", ...files]);
  gitCommand(["commit", "-m", VERSION_BUMP_SUBJECT]);
  log(`Bumped version ${previousVersion} -> ${version}`);
  const commitSha = gitCommand === git ? capture("git", ["rev-parse", "HEAD"]) : undefined;
  return {
    previousVersion,
    nextVersion: version,
    ...(commitSha ? { commitSha } : {}),
  };
}

/**
 * 只回退本流程刚创建的那个版本提升提交。
 *
 * 当前 HEAD 的 SHA 与 subject 都和记录一致时才 `reset --hard HEAD~1`；
 * 否则返回 `false` 原样不动，避免重写用户自己的提交。
 */
export function dropOwnVersionBumpCommit({
  gitCommand = git,
  headSubject = () => capture("git", ["log", "-1", "--pretty=%s"]),
  headSha = () => capture("git", ["rev-parse", "HEAD"]),
  commitSha,
} = {}) {
  if (!commitSha || headSha() !== commitSha || headSubject() !== VERSION_BUMP_SUBJECT) return false;
  gitCommand(["reset", "--hard", "HEAD~1"]);
  return true;
}

/**
 * 判断 origin/main 与 HEAD 之间是否已经有版本提升提交。
 * 有就复用它、不再新建，避免重试时叠出第二个 bump。
 */
export function hasVersionBumpAhead({
  captureCommand = (command, args) => capture(command, args),
} = {}) {
  const subjects = captureCommand("git", ["log", "--format=%s", "origin/main..HEAD"]);
  return subjects
    .split(/\r?\n/)
    .some((subject) => subject === VERSION_BUMP_SUBJECT || subject === LEGACY_VERSION_BUMP_SUBJECT);
}

/**
 * 在 origin/main 仍在移动的前提下做校验，最多 3 轮。
 *
 * 每轮：fetch → 记下当时的 origin/main → 丢掉上一轮的 bump → rebase → 复用或新建 patch 版本
 * 提升 → 全量校验 → 把行尾归一化产生的改动提交掉 → 再 fetch 比对。origin/main 在验证期间
 * 没变才算通过；3 轮都被别的提交插进来就抛错让用户稍后重试。
 * bump 每轮都基于刚 rebase 出来的基线重算，别的机器期间合进来的版本号不会变成
 * package.json 的 rebase 冲突。
 */
async function validateAgainstMovingMain(branch) {
  let versionBumpCommitSha;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    console.log(`Preparing merge attempt ${attempt}/3`);
    git(["fetch", "--prune", "origin"]);
    const baseBeforeValidation = originMainSha();
    dropOwnVersionBumpCommit({ commitSha: versionBumpCommitSha });
    rebaseOntoOriginMain(branch);
    if (hasVersionBumpAhead()) {
      versionBumpCommitSha = undefined;
      console.log("Reusing the existing patch version bump from this submission branch.");
    } else {
      const bump = await commitPatchVersionBump();
      versionBumpCommitSha = bump.commitSha;
    }
    validateWorkspace();
    if (hasWorkingTreeChanges()) {
      console.log("Committing automatic line ending normalization changes...");
      stageWorkspaceChanges();
      git(["commit", "-m", NORMALIZE_SUBJECT]);
    }
    git(["fetch", "--prune", "origin"]);
    const baseAfterValidation = originMainSha();
    if (baseBeforeValidation === baseAfterValidation) return;
    if (attempt === 3) {
      throw new Error("origin/main changed during validation too many times. Re-run submit later.");
    }
    console.log("origin/main changed during validation; rebasing and validating again.");
  }
}

/**
 * 推送分支并合并 PR：`--force-with-lease` 推送（rebase 过，需要覆盖远端）→ 已有 PR 就复用、
 * 否则 `gh pr create --title <含 [skip ci] 的标题>` → squash 合并（`--subject` 同标题） → 远端分支已被合并删除时跳过删除 → 切回 main 对齐
 * 并删掉本地工作分支。`alignMain` 供测试注入。
 */
export function pushPrAndMerge(
  branch,
  {
    gitCommand = git,
    ghCommand = gh,
    alignMain = alignMainWithOrigin,
    commitSubjects = () =>
      capture("git", ["log", "--reverse", "--format=%s", "origin/main..HEAD"]).split(/\r?\n/),
    log = console.log,
  } = {},
) {
  gitCommand(["push", "-u", "origin", `HEAD:${branch}`, "--force-with-lease"]);
  const subjects = commitSubjects().filter(Boolean);
  const title = launcherPrTitle(subjects, branch);

  const prView = ghCommand(["pr", "view", branch, "--json", "url", "-q", ".url"], {
    capture: true,
    allowFailure: true,
  });
  if (prView.status !== 0 || !prView.stdout.trim()) {
    const body = subjects.map((subject) => `- ${subject}`).join("\n");
    ghCommand([
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      branch,
      "--title",
      title,
      "--body",
      body,
    ]);
  } else {
    log(`PR already exists: ${prView.stdout.trim()}`);
    ghCommand(["pr", "edit", branch, "--title", title]);
  }

  ghCommand(["pr", "merge", branch, "--squash", "--subject", title]);
  const remoteBranch = gitCommand(
    ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
    { capture: true, allowFailure: true },
  );
  if (remoteBranch.status === 0) {
    gitCommand(["push", "origin", "--delete", branch], {
      capture: true,
      allowFailure: true,
    });
  }
  gitCommand(["fetch", "--prune", "origin"]);
  gitCommand(["switch", "main"]);
  alignMain();
  gitCommand(["branch", "-D", branch]);
  log("Merged into origin/main and cleaned up the work branch.");
}

/** 是否处于未完成的 rebase 中：`.git` 下存在 rebase-merge 或 rebase-apply 目录即算。 */
function rebaseInProgress() {
  const gitDir = capture("git", ["rev-parse", "--git-dir"]);
  return (
    existsSync(resolve(ROOT_DIR, gitDir, "rebase-merge")) ||
    existsSync(resolve(ROOT_DIR, gitDir, "rebase-apply"))
  );
}

/**
 * 菜单 5「提交当前工作到 main」：从当前状态走到 PR 合并。
 *
 * 完整的提交流程（保护本地改动 → 提交 → rebase origin/main → 校验 → PR → squash 合并 → 清理）
 * 见 docs/DEVELOPMENT.md 的 Cross-machine workflow；这里只负责前置判断与分支迁移：
 * detached HEAD、未完成的 rebase、以及在 main 上直接提交——后者先开一条 `work/...` 分支，
 * 只把当前工作搬过去；main 已领先 origin/main 时记下旧基点，稍后按它重放。
 */
async function submitAndMergePr(messageArg) {
  ensureGitAndGh();
  ensureMaintainerAccess();

  let branch = currentBranch();
  let divergentMainBase = null;
  if (!branch) throw new Error("Detached HEAD. Checkout or create a work branch first.");
  if (rebaseInProgress()) {
    throw new Error(`A rebase in progress is not finished yet.

Resolve the conflicted files, then run:
  git add <resolved files>
  git rebase --continue

After rebase finishes, choose option 5 again.`);
  }
  if (branch === "main") {
    if (!hasWorkingTreeChanges()) {
      throw new Error("Nothing to submit on main. Create a work branch or make changes first.");
    }
    git(["fetch", "--prune", "origin"]);
    const localMain = capture("git", ["rev-parse", "main"]);
    const remoteMain = originMainSha();
    branch = `work/${hostSlug()}-submit-${timestamp()}`;
    if (localMain !== remoteMain) {
      divergentMainBase = localMain;
      console.log(
        `main has local commits outside origin/main; moving only current work to ${branch}`,
      );
    } else {
      console.log(`On main with local changes; moving them to ${branch}`);
    }
    git(["switch", "-c", branch]);
  }

  await commitPendingChanges(messageArg);
  if (divergentMainBase) {
    rebaseOntoOriginMain(branch, { upstreamBase: divergentMainBase });
  }
  await validateAgainstMovingMain(branch);
  pushPrAndMerge(branch);
}

/**
 * 菜单 6「执行集成/发布」：给 latest main 打一个附注标签并推送。
 *
 * 前置条件：工作区干净、本地 main 与 origin/main 一致（不一致直接抛错，不允许在落后或领先的
 * main 上发版）；严格标签与全部 workspace 包版本一致，校验后的 Web 构建标记属于本次干净 main。
 * 不自动提升版本；推送标签不代表已有 CI/CD，产物打包/分发仍须显式执行。
 */
function releaseTagVersion(tag) {
  const numeric = "(?:0|[1-9][0-9]*)";
  const identifier = `(?:${numeric}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
  const pattern = new RegExp(
    `^v${numeric}\\.${numeric}\\.${numeric}(?:-${identifier}(?:\\.${identifier})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  );
  const match = typeof tag === "string" ? pattern.exec(tag) : null;
  if (!match || match[0] !== tag)
    throw new Error("Release tag must be strict vSemVer (for example v0.2.74).");
  return tag.slice(1);
}

function verifyReleasePackageVersions(rootDir, tag) {
  const version = releaseTagVersion(tag);
  const files = [join(rootDir, "package.json")];
  for (const group of ["apps", "packages"]) {
    const directory = join(rootDir, group);
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(directory, entry.name, "package.json");
      if (existsSync(file)) files.push(file);
    }
  }
  for (const file of files) {
    const actual = JSON.parse(readFileSync(file, "utf8")).version;
    if (actual !== version)
      throw new Error(
        `Release version mismatch: ${file} has ${actual}; ${tag} requires ${version}.`,
      );
  }
}

function verifyReleaseBuild(rootDir, head) {
  const directory = join(rootDir, "apps", "web", ".next");
  let metadata;
  try {
    if (!readFileSync(join(directory, "BUILD_ID"), "utf8").trim())
      throw new Error("missing build ID");
    metadata = JSON.parse(readFileSync(join(directory, "muvka-build.json"), "utf8"));
  } catch {
    throw new Error(
      "Release build metadata is missing or invalid; rebuild this main before tagging.",
    );
  }
  // version 是构建标记格式版本，产品版本来自本次已核验的 package 文件和同一 Git commit。
  if (
    metadata.version !== 1 ||
    metadata.gitHead !== head ||
    metadata.workingTree !== "clean" ||
    typeof metadata.builtAt !== "string" ||
    !Number.isFinite(Date.parse(metadata.builtAt))
  ) {
    throw new Error(
      "Release build metadata must describe this clean main commit; rebuild before tagging.",
    );
  }
}

export async function releaseVersion(
  tagArg,
  {
    rootDir = ROOT_DIR,
    ensureTools = ensureGitAndGh,
    ensureAccess = ensureMaintainerAccess,
    requestTag = askReleaseTag,
    hasChanges = hasWorkingTreeChanges,
    gitCommand = git,
    captureCommand = capture,
    alignMain = alignMainWithOrigin,
    getRemoteMain = originMainSha,
    validate = validateWorkspace,
    log = console.log,
  } = {},
) {
  const tag = tagArg ?? (await requestTag());
  releaseTagVersion(tag);
  ensureTools();
  ensureAccess();
  if (hasChanges()) {
    throw new Error("Release requires a clean working tree.");
  }

  gitCommand(["fetch", "--prune", "origin"]);
  gitCommand(["switch", "main"]);
  alignMain();
  const local = captureCommand("git", ["rev-parse", "main"]);
  const remote = getRemoteMain();
  if (local !== remote) throw new Error("Local main is not equal to origin/main.");

  verifyReleasePackageVersions(rootDir, tag);
  // PR 的同内容缓存可能带 pre-squash HEAD；发布必须生成本次 main 的干净构建身份。
  await validate({ forceBuild: true });
  if (hasChanges()) throw new Error("Release requires a clean working tree after validation.");
  if (captureCommand("git", ["rev-parse", "HEAD"]) !== local)
    throw new Error("Validated main is not equal to the current HEAD.");
  verifyReleasePackageVersions(rootDir, tag);
  verifyReleaseBuild(rootDir, local);
  gitCommand(["tag", "-a", tag, local, "-m", `Release ${tag}`]);
  gitCommand(["push", "origin", tag]);
  log(
    `Pushed ${tag}. Local validation passed for ${local}. Package and distribute release artifacts explicitly; this repository has no CI/CD pipeline.`,
  );
}

/**
 * 执行一个菜单动作，把失败完全隔离在一处（一键脚本失败处理）。
 *
 * 动作失败只打印错误并返回 `{ ok: false, message }`，绝不把异常抛回菜单循环——
 * 安装失败、git 冲突或网络故障都不能终止启动器会话。成功返回 `{ ok: true }`。
 */
export async function runMenuAction(action, { log = console.log, error = console.error } = {}) {
  try {
    await action();
    return { ok: true };
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    error("");
    error(`ERROR: ${message}`);
    error("操作失败，已返回主菜单。请按上方具体错误处理；启动不会自动安装或修复运行时。");
    return { ok: false, message };
  }
}

/**
 * 交互菜单主循环：打印菜单 → 读选项 → 未知选项重问 → 退出项返回 → 动作失败也继续。
 * stdin 结束（管道关闭或终端挂断）就退出，不抛错。
 */
async function menu() {
  while (true) {
    printMenu();
    let choice;
    try {
      choice = await ask("\n请选择：");
    } catch {
      // stdin 已结束（管道关闭 / 终端挂断），没有可读的输入了。
      return;
    }
    if (input.readableEnded) return;
    const item = MENU.find(([key]) => key === choice);
    if (!item) {
      console.log("未知选项。");
      continue;
    }
    if (!item[2]) return;
    await runMenuAction(item[2]);
    console.log("");
  }
}

/**
 * 命令分发：无参数或 `menu` 进交互菜单；`--menu-text` 只打印菜单标签（launcher 契约测试用）；
 * 未知命令先打用法再抛错（外层把退出码置 1）。
 */
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "menu") return menu();
  if (command === "--help" || command === "-h") return usage();
  if (command === "--menu-text") return printMenu();
  if (command === "install") return installWorkspace();
  if (command === "start-web") return startWeb();
  if (command === "start-desktop") return startDesktop();
  if (command === "start-web-desktop") return startWebDesktop();
  if (command === "pull-main") return pullLatestMain();
  if (command === "branch") return createWorkBranch(args[0]);
  if (command === "submit-merge") return submitAndMergePr(args.join(" ") || undefined);
  if (command === "release") return releaseVersion(args[0]);
  usage();
  throw new Error(`Unknown command: ${command}`);
}

// 仅在作为入口直接运行时执行 main：被 import（测试、其他脚本）时只暴露上面的导出。
// 顶层捕获保证任何命令失败都以非零退出码结束，CI/外层脚本能看到。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("");
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
}
