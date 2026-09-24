#!/usr/bin/env node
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
const DEFAULT_PORT = process.env.MARKARTLAND_PORT ?? "4520";
const SQLITE_PREBUILD_MIRROR = "https://npmmirror.com/mirrors/better-sqlite3";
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

const MENU = [
  ["1", "安装或修复依赖", installWorkspace],
  ["2", "启动 Web 应用", startWeb],
  ["3", "启动桌面应用（固定 Electron）", startDesktop],
  ["4", "拉取最新 main", pullLatestMain],
  ["5", "提交当前工作到 main", submitAndMergePr],
  ["6", "执行集成/发布", releaseVersion],
  ["7", "退出", null],
];

function printMenu() {
  console.log("MarkArtLand");
  console.log("");
  for (const [key, label] of MENU) {
    console.log(`${key}. ${label}`);
  }
}

function usage() {
  console.log(`Usage: node scripts/markartland.mjs [command]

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
  submit-merge [msg]   Commit, rebase latest origin/main, validate, PR, merge
                       If a rebase was just resolved, the same command resumes
  release <tag>        Validate latest main and push a version tag

Options:
  --menu-text          Print menu labels for launcher contract tests
  --help, -h           Show this help
`);
}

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

function capture(command, args) {
  return run(command, args, { capture: true }).stdout.trim();
}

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

function requireCommand(command, hint) {
  if (!commandWorks(command)) {
    throw new Error(`${command} is required. ${hint}`);
  }
}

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

const WINDOWS_GH_INSTALL_PATHS = [
  ["ProgramFiles", "GitHub CLI", "gh.exe"],
  ["ProgramW6432", "GitHub CLI", "gh.exe"],
  ["LOCALAPPDATA", "Programs", "GitHub CLI", "gh.exe"],
];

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
  if (env.MARKARTLAND_GH_PATH?.trim()) {
    candidates.push({ command: env.MARKARTLAND_GH_PATH.trim(), argsPrefix: [], shell: false });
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
    "GitHub CLI (gh) is required. Install it from https://cli.github.com/ or set MARKARTLAND_GH_PATH to gh.exe.",
  );
}

export function resolvePnpmCommand(
  args,
  { platform = process.platform, env = process.env, commandWorks: works = commandWorks } = {},
) {
  // The repository declares a package-manager version in package.json. Let
  // Corepack read that declaration before considering a global pnpm shim;
  // otherwise a newer global pnpm can recreate node_modules during startup
  // and leave the Web runtime without its Next executable.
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
    "pnpm is required. Explicitly prepare pnpm@10.6.2 with Corepack first; startup will not download it.",
  );
}

function pnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  run(command, commandArgs, options);
}

export function registryEnv(registry = INSTALL_REGISTRIES[0], baseEnv = process.env) {
  return {
    ...baseEnv,
    npm_config_registry: registry.registry,
    npm_config_better_sqlite3_binary_host_mirror: SQLITE_PREBUILD_MIRROR,
  };
}

const REGISTRY_NETWORK_ERROR =
  /\b(ETIMEDOUT|ERR_SOCKET_TIMEOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|ERR_PNPM_META_FETCH_FAIL|EACCES)\b/i;
const REGISTRY_URL = /https?:\/\/[^\s]+(?:registry|npm|mirror)[^\s]*/i;

export function isRegistryNetworkFailure(result) {
  const text = [result?.stdout, result?.stderr, result?.error?.message].filter(Boolean).join("\n");
  return REGISTRY_NETWORK_ERROR.test(text) && REGISTRY_URL.test(text);
}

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

export function sqlitePrebuildCommand({ resolveModule = requireFromWeb.resolve } = {}) {
  const packageDir = dirname(resolveModule("better-sqlite3/package.json"));
  return {
    command: process.execPath,
    args: [resolveModule("prebuild-install/bin.js", { paths: [packageDir] }), "--verbose"],
    cwd: packageDir,
  };
}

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

export function hasRuntimeWebBuild({ rootDir = ROOT_DIR } = {}) {
  return hasRuntimeWebBuildMarker({ rootDir }) && hasRuntimeWebDependency({ rootDir });
}

export function hasCurrentRuntimeWebBuild({ rootDir = ROOT_DIR } = {}) {
  if (!hasRuntimeWebBuild({ rootDir })) return false;

  const metadataPath = join(rootDir, "apps", "web", ".next", "markartland-build.json");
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
  // A dirty tree (at build time, now, or both) cannot be summarized by HEAD: the two
  // dirty states may be entirely different edits. Judge by timestamps, as in a tree
  // with no Git identity — rebuilding on every launch otherwise turns any transient
  // Windows file lock during one of those rebuilds into a failed startup.
  return hasCurrentBuildByMtime({ rootDir, metadata });
}

/**
 * `apps/web/src` only exists in a source tree: scripts/package-portable.mjs strips it and
 * then refuses to ship a runtime that still has it. So its presence — not `.git` — is what
 * distinguishes "someone can edit this and expect the build to follow" from a shipped
 * runtime that has no sources to rebuild from.
 */
function hasWebSourceTree({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", "src"));
}

// Walking every build input on each launch is cheap (a few thousand files, tens of
// milliseconds) and needs no curated file list, which would silently rot the moment a
// workspace package or config file is added. Directories holding generated artifacts,
// audit output and runtime scratch data are pruned so writing them never looks like a
// source edit.
const BUILD_INPUT_IGNORED_DIRS = new Set([
  ".agents",
  ".cache",
  ".codex-bin",
  ".git",
  ".markgate",
  ".next",
  ".pnpm-store",
  ".turbo",
  ".zcode",
  "audit",
  "build",
  "coverage",
  "dist",
  "logs",
  "node_modules",
  "playwright-report",
  "temp",
  "test-results",
  "tmp",
]);

/**
 * Newest modification time among the files a Web build consumes, or null when the tree
 * holds no build inputs at all. Ignores directory symlinks (Dirent.isDirectory() is false
 * for them) so a linked workspace cannot spin the walk, and treats unreadable entries as
 * absent rather than failing the launch.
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
 * Freshness by timestamp for trees Git cannot summarize: one with no `.git` at all (an
 * unpacked copy, or this repository's own workspaces, which ship without it), or one
 * whose working tree is dirty — the recorded "dirty" and the current "dirty" may be
 * entirely different edits, so HEAD alone proves nothing. Falling back to "trust the
 * build" served shipped runtimes but silently kept serving a stale bundle after every
 * source edit, so compare timestamps instead: a source tree is current only when no
 * build input is newer than the recorded build time. A missing timestamp cannot prove
 * freshness, so it rebuilds.
 */
function hasCurrentBuildByMtime({ rootDir, metadata }) {
  if (!hasWebSourceTree({ rootDir })) return true;
  const builtAtMs = Date.parse(metadata?.builtAt ?? "");
  if (!Number.isFinite(builtAtMs)) return false;
  const newest = newestBuildInputMtimeMs({ rootDir });
  return newest === null ? false : newest.mtimeMs <= builtAtMs;
}

function currentGitBuildState(rootDir) {
  const head = gitOutput(rootDir, ["rev-parse", "HEAD"]);
  const status = gitOutput(rootDir, ["status", "--porcelain", "--untracked-files=all"]);
  if (head === null || status === null) return null;
  return { head, workingTree: status ? "dirty" : "clean" };
}

function gitOutput(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}

function hasRuntimeWebBuildMarker({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", ".next", "BUILD_ID"));
}

function hasRuntimeWebDependency({ rootDir = ROOT_DIR } = {}) {
  return existsSync(join(rootDir, "apps", "web", "node_modules", "next", "dist", "bin", "next"));
}

export function runtimeWebBuildArgs() {
  // Include workspace dependencies so source changes in shared/db/agent/etc.
  // are compiled before Next consumes their package exports. A Web-only build
  // can otherwise reuse stale dist declarations and fail during type checking.
  return ["--filter", "@markartland/web...", "build"];
}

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
  runBuild(runtimeWebBuildArgs());
}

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

export async function prepareWorkspaceDependencies({
  rootDir = ROOT_DIR,
  fetchDependencies = pnpmWithRegistryFallback,
  resolveCommand = resolvePnpmCommand,
  runCommand = runInstallProcess,
} = {}) {
  // Fetch in a disposable directory on the same volume: pnpm fetch may populate
  // a virtual store. A failed download must not touch the live node_modules.
  const tempRoot = join(rootDir, ".tmp");
  mkdirSync(tempRoot, { recursive: true });
  const staging = mkdtempSync(join(tempRoot, "dependency-fetch-"));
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

function spawnPnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  return spawn(command, commandArgs, {
    ...pnpmSpawnOptions({ shell: options.shell }),
    cwd: ROOT_DIR,
  });
}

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

function git(args, options) {
  return run("git", args, options);
}

function gh(args, options) {
  const [command, commandArgs, commandOptions] = resolveGhCommand(args);
  return run(command, commandArgs, { ...commandOptions, ...options });
}

function ensureGitAndGh() {
  requireCommand("git", "Install Git.");
  resolveGhCommand(["auth", "status"]);
  gh(["auth", "status"], { capture: true });
}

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

function currentBranch() {
  return capture("git", ["branch", "--show-current"]);
}

function originMainSha() {
  return capture("git", ["rev-parse", "origin/main"]);
}

function hasWorkingTreeChanges() {
  return capture("git", ["status", "--porcelain"]).length > 0;
}

/**
 * Stage the repository root deliberately, while refusing obvious secret and
 * runtime artifacts when they are newly untracked. The launcher is allowed to
 * commit the user's current work, but a blanket stage must not turn a local
 * credential, database, or private key into a commit by accident.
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

function slug(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function hostSlug() {
  const host =
    process.env.COMPUTERNAME ??
    process.env.HOSTNAME ??
    run("git", ["config", "user.name"], { capture: true, allowFailure: true }).stdout.trim() ??
    "local";
  return slug(host) || "local";
}

function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// One classic-events readline session for the whole launcher. Lines that
// arrive between two questions (fast typists, piped/automated input) are
// queued instead of dropped — readline/promises' question() loses them, which
// used to strand the menu mid-flow.
let menuReadlineInstance = null;
const queuedMenuLines = [];
let menuLineWaiter = null;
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

async function askCommitMessage(defaultMessage) {
  const message = await ask(`提交说明 [${defaultMessage}]: `);
  return message || defaultMessage;
}

async function askTopic() {
  const topic = await ask("分支主题（可留空）：");
  return topic;
}

async function askReleaseTag() {
  const tag = await ask("发布标签，例如 v0.1.1：");
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new Error("Release tag must look like v0.1.1.");
  }
  return tag;
}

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
  pnpm(["--filter", "@markartland/db", "generate"]);
  pnpm(["build"]);
}

async function startWeb() {
  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  // Keep production navigation responsive without rebuilding unchanged sources.
  // Developers who need hot reload can still run `pnpm --filter @markartland/web dev` directly.
  const runtime = await launchRuntime();
  console.log(`Web app is ready at ${runtime.origin}`);
  openSystemBrowser(runtime.origin);
  if (!runtime.child) return;
  const cleanup = () => stopRuntime(runtime, "launcher_exit").finally(() => process.exit());
  installShellExitCleanup(cleanup);
  await new Promise((resolveDone) => runtime.child?.once("exit", resolveDone));
}

// Desktop shell strategy (user decision 2026-09-22, option B "coexist"):
//   - Default:   pinned Electron window (scripts/desktop-main.mjs) over runtime-host.
//   - Fallback:  the lightweight shell — runtime-host + system browser — used when no
//                prepared Electron runtime is present, or explicitly via start-web-desktop.
// Both paths share the same runtime-host backend; Electron is a window shell layered on
// top of it, so the two are complements rather than competing implementations.
//
// Option 3 stays launch-only: when Electron is not prepared it degrades to the browser
// shell and points at `pnpm desktop:prepare`. It never installs anything itself.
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
  // A service already running for this data root is reused by the desktop host;
  // rebuilding here would wipe its live `.next` (open twice must be harmless).
  const reusable = await findReusableRuntime(resolveRuntimeLayout({ root: ROOT_DIR }), {
    onWait: () => console.log(WAITING_FOR_OTHER_LAUNCH),
  });
  if (reusable) reportReuse(reusable, console.log);
  else ensureRuntimeWebBuild();
  const env = { ...process.env, MARKARTLAND_RUNTIME_NODE: process.execPath };
  Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
  const child = spawn(executable, [join(ROOT_DIR, "scripts", "desktop-main.mjs")], {
    cwd: ROOT_DIR,
    env,
    stdio: "inherit",
  });
  // Give the desktop host a normal quit/disconnect path so only its own
  // backend is stopped. The host also handles parent IPC disconnection.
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
 * Read-only check for the coexistence fallback: has a desktop runtime been prepared?
 * Only inspects the receipt file — never downloads, installs, or probes anything, so
 * option 3 stays launch-only. A prepared-but-broken runtime still routes through
 * requirePreparedElectron(), which owns the precise failure diagnostics.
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
 * Lightweight desktop shell: start the runtime host and open the system browser.
 * This is the Electron-free path retained after the 2026-09-22 coexistence decision.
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

const WAITING_FOR_OTHER_LAUNCH = "Another MarkArtLand launch is starting; waiting to reuse it…";

function reportReuse(instance, log) {
  log(`MarkArtLand is already running; reusing it at http://127.0.0.1:${instance.port}.`);
  if (instance.stale) {
    log(
      "The running service is an older version — stop it and launch again to pick up the update.",
    );
  }
}

/**
 * Opening twice is idempotent: a live, healthy service for this data root is
 * reused as-is — no rebuild (a rebuild wipes the live server's `.next`), no
 * error. Only when a new service has to start is the build ensured, BEFORE the
 * runtime lock is reserved, so a failed build never leaves a reservation.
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
  // Browser-shell launches use Next's production server. Ensure its build exists
  // before reserving the runtime lock or asking Next to start.
  ensureBuild();
  const instance = await acquireInstance(layout, {
    port: Number(DEFAULT_PORT),
    onWait: () => log(WAITING_FOR_OTHER_LAUNCH),
  });
  if (instance.kind === "reused") reportReuse(instance, log);
  return start(layout, instance);
}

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

export function pullLatestMain({ rootDir = ROOT_DIR, log = console.log, runPnpm = pnpm } = {}) {
  requireCommand("git", "Install Git.");
  const runGit = (args, options = {}) => run("git", args, { ...options, cwd: rootDir });
  const captureGit = (args) => runGit(args, { capture: true }).stdout.trim();

  // Local edits must not block syncing main: commit them on whatever branch is
  // currently checked out (feature branch or main) before switching, so a
  // concurrent remote update on main never collides with unfinished local work.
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
  // If the autosave commit above landed on main, alignMainWithOrigin already
  // quarantines any local-only main commits onto a recovery branch before
  // resetting main to origin/main — the same safety net divergent local main
  // commits get, so autosaved WIP is never silently discarded.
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

function validateWorkspace() {
  ensureDependencies();
  const normalized = normalizeTrackedTextFileLineEndings({ rootDir: ROOT_DIR });
  if (normalized.length) {
    console.log(`Normalized repository line endings: ${normalized.length} file(s)`);
  }
  pnpm(["lint"]);
  pnpm(["typecheck"]);
  pnpm(["test"]);
  pnpm(["build"]);
}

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
  node scripts/markartland.mjs submit-merge

To abandon this submit attempt and return to the pre-rebase branch state:
  git rebase --abort${conflictList}`);
}

export function documentMergeGitConfig() {
  const driverPath = resolve(dirname(fileURLToPath(import.meta.url)), "document-merge-driver.mjs");
  const driver = `"${process.execPath}" "${driverPath}" "%O" "%A" "%B" "%P"`;
  return [
    "-c",
    "merge.markartland-document.name=MarkArtLand document merge",
    "-c",
    `merge.markartland-document.driver=${driver}`,
  ];
}

function unresolvedPaths(runGit) {
  const output = runGit(["diff", "--name-only", "--diff-filter=U", "-z"], {
    capture: true,
  }).stdout;
  return output.split("\0").filter(Boolean);
}

function readIndexStage(runGit, stage, path) {
  const result = runGit(["show", `:${stage}:${path}`], {
    capture: true,
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout : null;
}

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
  git(["commit", "-m", message]);
}

const VERSION_BUMP_SUBJECT = "chore: bump patch version";

// Replaces the retired Version workflow: the patch bump now rides in the pull request instead of
// arriving as a bot commit pushed onto main after the merge.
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

// The bump is recomputed from the freshly rebased base on every attempt, so a version another
// machine merged in the meantime never turns into a package.json rebase conflict.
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

export function hasVersionBumpAhead({
  captureCommand = (command, args) => capture(command, args),
} = {}) {
  const subjects = captureCommand("git", ["log", "--format=%s", "origin/main..HEAD"]);
  return subjects.split(/\r?\n/).some((subject) => subject === VERSION_BUMP_SUBJECT);
}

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
      git(["commit", "-m", "chore: normalize line endings"]);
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

export function pushPrAndMerge(
  branch,
  { gitCommand = git, ghCommand = gh, alignMain = alignMainWithOrigin, log = console.log } = {},
) {
  gitCommand(["push", "-u", "origin", `HEAD:${branch}`, "--force-with-lease"]);

  const prView = ghCommand(["pr", "view", branch, "--json", "url", "-q", ".url"], {
    capture: true,
    allowFailure: true,
  });
  if (prView.status !== 0 || !prView.stdout.trim()) {
    ghCommand(["pr", "create", "--base", "main", "--head", branch, "--fill"]);
  } else {
    log(`PR already exists: ${prView.stdout.trim()}`);
  }

  ghCommand(["pr", "merge", branch, "--squash"]);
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

function rebaseInProgress() {
  const gitDir = capture("git", ["rev-parse", "--git-dir"]);
  return (
    existsSync(resolve(ROOT_DIR, gitDir, "rebase-merge")) ||
    existsSync(resolve(ROOT_DIR, gitDir, "rebase-apply"))
  );
}

async function submitAndMergePr(messageArg) {
  ensureGitAndGh();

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

async function releaseVersion(tagArg) {
  ensureGitAndGh();
  const tag = tagArg ?? (await askReleaseTag());
  if (hasWorkingTreeChanges()) {
    throw new Error("Release requires a clean working tree.");
  }

  git(["fetch", "--prune", "origin"]);
  git(["switch", "main"]);
  alignMainWithOrigin();
  const local = capture("git", ["rev-parse", "main"]);
  const remote = originMainSha();
  if (local !== remote) throw new Error("Local main is not equal to origin/main.");

  validateWorkspace();
  git(["tag", "-a", tag, "-m", `Release ${tag}`]);
  git(["push", "origin", tag]);
  console.log(`Pushed ${tag}. Release CI/CD will run from the tag.`);
}

/**
 * Run one menu action with full failure containment (一键脚本失败处理).
 * A failed action reports the error and returns instead of propagating, so
 * the interactive menu loop always survives — a bad install, a git conflict
 * or a network failure must never kill the launcher session.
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

async function menu() {
  while (true) {
    printMenu();
    let choice;
    try {
      choice = await ask("\n请选择：");
    } catch {
      // stdin ended (closed pipe / terminal hangup) — nothing left to read.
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("");
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
}
