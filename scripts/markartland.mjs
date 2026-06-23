#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { isManagedDocumentPath, mergeDocuments } from "./document-merge.mjs";
import { normalizeTrackedTextFileLineEndings } from "./repository-policy.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = process.env.MARKARTLAND_PORT ?? "4520";
const BIOME_VERSION = "1.9.4";
const ELECTRON_REBUILD_VERSION = "3.6.1";
const INSTALL_REGISTRIES = [
  {
    name: "npmjs",
    registry: "https://registry.npmjs.org/",
    electronMirror: "https://github.com/electron/electron/releases/download/",
  },
  {
    name: "aliyun",
    registry: "https://registry.npmmirror.com/",
    electronMirror: "https://npmmirror.com/mirrors/electron/",
  },
  {
    name: "tsinghua",
    registry: "https://mirrors.tuna.tsinghua.edu.cn/npm/",
    electronMirror: "https://mirrors.tuna.tsinghua.edu.cn/electron/",
  },
  {
    name: "tencent",
    registry: "https://mirrors.cloud.tencent.com/npm/",
    electronMirror: "https://mirrors.cloud.tencent.com/electron/",
  },
];

const MENU = [
  ["1", "安装或修复依赖", installWorkspace],
  ["2", "启动 Web 应用", startWeb],
  ["3", "启动桌面应用", startDesktop],
  ["4", "拉取最新 main", pullLatestMain],
  ["5", "提交当前工作到 main", submitAndMergePr],
  ["6", "打包当前系统安装包", packageInstaller],
  ["7", "执行集成/发布", releaseVersion],
  ["8", "退出", null],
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
  start-desktop        Start the Web server and open Electron
  pull-main            Safely align local main with origin/main
  branch [topic]       Create a short-lived work branch from origin/main
  submit-merge [msg]   Commit, rebase latest origin/main, validate, PR, merge
                       If a rebase was just resolved, the same command resumes
  package              Build the installer for the current OS
  release <tag>        Validate latest main and push a version tag

Options:
  --menu-text          Print menu labels for launcher contract tests
  --help, -h           Show this help
`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT_DIR,
    env: options.env ?? process.env,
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
    stdio: "ignore",
    shell: options.shell ?? false,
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

export function resolvePnpmCommand(
  args,
  { platform = process.platform, env = process.env, commandWorks: works = commandWorks } = {},
) {
  for (const candidate of commandCandidates("pnpm", platform, env)) {
    if (
      works(candidate.command, [...candidate.argsPrefix, "--version"], { shell: candidate.shell })
    ) {
      return [candidate.command, [...candidate.argsPrefix, ...args], { shell: candidate.shell }];
    }
  }
  for (const candidate of commandCandidates("corepack", platform, env)) {
    if (
      works(candidate.command, [...candidate.argsPrefix, "--version"], { shell: candidate.shell })
    ) {
      return [
        candidate.command,
        [...candidate.argsPrefix, "pnpm", ...args],
        { shell: candidate.shell },
      ];
    }
  }
  throw new Error("pnpm is required. Install pnpm or enable Corepack.");
}

function pnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  run(command, commandArgs, options);
}

export function registryEnv(registry = INSTALL_REGISTRIES[0], baseEnv = process.env) {
  return {
    ...baseEnv,
    npm_config_registry: registry.registry,
    ELECTRON_MIRROR: registry.electronMirror,
    electron_mirror: registry.electronMirror,
    ELECTRON_CUSTOM_DIR: "",
    npm_config_electron_mirror: registry.electronMirror,
  };
}

export function pnpmWithRegistryFallback(
  args,
  { cwd = ROOT_DIR, label = "pnpm command", registries = INSTALL_REGISTRIES } = {},
) {
  let lastError = null;
  for (const registry of registries) {
    const [command, commandArgs, options] = resolvePnpmCommand(args, {
      env: registryEnv(registry),
    });
    console.log(`${label}: trying ${registry.name} mirror (${registry.registry})`);
    const result = run(command, commandArgs, {
      ...options,
      cwd,
      env: registryEnv(registry),
      allowFailure: true,
    });
    if (result.status === 0) return;
    lastError = new Error(`${label} failed with ${registry.name} mirror`);
  }
  throw lastError ?? new Error(`${label} failed`);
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
}

export async function shouldSkipWebStart({
  port = DEFAULT_PORT,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/auth/me`);
    if (!response.ok) return false;
    log(`Web app is already running at http://127.0.0.1:${port}`);
    return true;
  } catch {
    return false;
  }
}

function git(args, options) {
  return run("git", args, options);
}

function gh(args, options) {
  return run("gh", args, options);
}

function ensureGitAndGh() {
  requireCommand("git", "Install Git.");
  requireCommand("gh", "Install the GitHub CLI: https://cli.github.com/");
  gh(["auth", "status"], { capture: true });
}

function ensureDependencies() {
  if (!existsSync(resolve(ROOT_DIR, "node_modules"))) {
    throw new Error("Dependencies are missing. Choose option 1 first.");
  }
}

function electronExecutablePath(electronDir, platform = process.platform) {
  if (platform === "win32") {
    const exe = join(electronDir, "dist", "electron.exe");
    return existsSync(exe) ? exe : null;
  }
  if (platform === "darwin") {
    const exe = join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron");
    return existsSync(exe) ? exe : null;
  }
  const exe = join(electronDir, "dist", "electron");
  return existsSync(exe) ? exe : null;
}

export function electronInstallState(rootDir = ROOT_DIR, platform = process.platform) {
  const electronDir = resolve(rootDir, "apps", "desktop", "node_modules", "electron");
  const installScript = join(electronDir, "install.js");
  const executable = electronExecutablePath(electronDir, platform);
  return {
    installed: existsSync(join(electronDir, "path.txt")) || !!executable,
    executable,
    installScript,
  };
}

export function electronInstallEnv(baseEnv = process.env, platform = process.platform) {
  if (platform !== "win32") return baseEnv;
  const existing = baseEnv.NODE_OPTIONS ?? "";
  if (existing.split(/\s+/).includes("--use-system-ca")) return baseEnv;
  return {
    ...baseEnv,
    NODE_OPTIONS: [existing, "--use-system-ca"].filter(Boolean).join(" "),
  };
}

function ensureElectronInstalled() {
  const state = electronInstallState();
  if (state.installed) return;
  if (!existsSync(state.installScript)) {
    throw new Error("Electron is missing. Choose option 1 to install dependencies first.");
  }
  console.log("Repairing Electron install...");
  run(process.execPath, [state.installScript], {
    cwd: dirname(state.installScript),
    env: electronInstallEnv(),
  });
  if (!electronInstallState().installed) {
    throw new Error(
      "Electron failed to install correctly. Re-run option 1 to reinstall dependencies.",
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

async function ask(question) {
  const rl = createInterface({ input, output });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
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

function installWorkspace() {
  requireCommand("node", "Install Node.js 20 or newer.");
  pnpmWithRegistryFallback(["install"], { label: "Install dependencies" });
  pnpm(["--filter", "@markartland/db", "generate"]);
  pnpm(["build"]);
  ensureElectronInstalled();
}

async function startWeb() {
  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  if (await shouldSkipWebStart()) return;
  // Run a production build + `next start`, never `next dev`. Dev mode compiles
  // each route on demand (a ~0.7s stall the first time you open a page) and
  // ships ~15 MB of unminified JS per page, which is what made navigating feel
  // sluggish. A prod build is pre-compiled and minified (~130 KB/page), so
  // pages open near-instantly. Turbo caches the build, so this only does real
  // work on the first run or after source changes. Developers who want hot
  // reload can still run `pnpm --filter @markartland/web dev` directly.
  pnpm(["build"]);
  if (await shouldSkipWebStart()) return;
  pnpm(["--filter", "@markartland/web", "start"]);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForWeb() {
  const url = `http://127.0.0.1:${DEFAULT_PORT}/api/auth/me`;
  for (let i = 0; i < 75; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await sleep(400);
  }
  throw new Error(`Web server did not become ready at http://127.0.0.1:${DEFAULT_PORT}`);
}

async function startDesktop() {
  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  ensureElectronInstalled();
  // Build everything for production first (turbo-cached: only real work on the
  // first run or after changes), then host it with `next start`. This is the
  // fix for sluggish page switching — see startWeb for the full reasoning.
  pnpm(["build"]);
  const web = (await shouldSkipWebStart())
    ? null
    : spawnPnpm(["--filter", "@markartland/web", "start"]);
  const stopWeb = () => {
    terminateProcessTree(web);
  };
  installShellExitCleanup(stopWeb);
  try {
    await waitForWeb();
    pnpm(["--filter", "@markartland/desktop", "dev"]);
  } finally {
    stopWeb();
  }
}

function pullLatestMain() {
  requireCommand("git", "Install Git.");
  if (hasWorkingTreeChanges()) {
    throw new Error("You have uncommitted changes. Commit or stash them before pulling main.");
  }

  git(["fetch", "--prune", "origin"]);
  git(["switch", "main"]);
  const before = capture("git", ["rev-parse", "HEAD"]);
  alignMainWithOrigin();
  const after = capture("git", ["rev-parse", "HEAD"]);

  const lockChanged =
    run("git", ["diff", "--quiet", before, after, "--", "pnpm-lock.yaml"], {
      allowFailure: true,
    }).status !== 0;
  const packagesChanged =
    run("git", ["diff", "--quiet", before, after, "--", "packages"], {
      allowFailure: true,
    }).status !== 0;

  if (lockChanged) pnpm(["install"]);
  if (lockChanged || packagesChanged) pnpm(["--filter", "./packages/*", "build"]);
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

function autoFixBiome() {
  // Run `biome check --write` to auto-fix all formatting and import-order
  // issues before the lint step. Uses pnpm exec so it resolves the workspace-
  // local Biome binary on both macOS and Windows without a global install.
  // allowFailure: true so that a non-zero exit (e.g. unfixable lint errors)
  // does not abort here – pnpm lint below will surface those properly.
  const [cmd, baseArgs, opts] = resolvePnpmCommand(["exec", "biome", "check", "--write", "."]);
  const result = run(cmd, baseArgs, { allowFailure: true, shell: opts.shell ?? false });

  if (result.status !== 0 && result.status !== null) {
    // pnpm exec couldn't find biome; fall back to pnpm dlx (downloads on demand)
    console.log(`Local Biome not found; trying pnpm dlx @biomejs/biome@${BIOME_VERSION} …`);
    const [dlxCmd, dlxArgs, dlxOpts] = resolvePnpmCommand([
      "dlx",
      `@biomejs/biome@${BIOME_VERSION}`,
      "check",
      "--write",
      ".",
    ]);
    run(dlxCmd, dlxArgs, { allowFailure: true, shell: dlxOpts.shell ?? false });
  }

  // Re-stage any files that Biome rewrote so they are included in the commit.
  const dirty =
    run("git", ["diff", "--quiet"], { allowFailure: true }).status !== 0 ||
    run("git", ["diff", "--cached", "--quiet"], { allowFailure: true }).status !== 0;
  if (dirty) {
    if (process.env.MARKARTLAND_NO_GIT) {
      console.log("Auto-fixed Biome formatting/import issues (skipping git add in local mode).");
    } else {
      console.log("Auto-fixed Biome formatting/import issues; re-staging files.");
      git(["add", "-A"]);
    }
  }
}

function validateWorkspace() {
  ensureDependencies();
  const normalized = normalizeTrackedTextFileLineEndings({ rootDir: ROOT_DIR });
  if (normalized.length) {
    console.log(`Normalized repository line endings: ${normalized.length} file(s)`);
  }
  autoFixBiome();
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
  const driver = `"${process.execPath}" "${driverPath}" %O %A %B %P`;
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
  git(["add", "-A"]);
  const normalized = normalizeTrackedTextFileLineEndings({ rootDir: ROOT_DIR });
  if (normalized.length) {
    console.log(`Normalized repository line endings: ${normalized.length} file(s)`);
    git(["add", "-A"]);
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

function validateAgainstMovingMain(branch) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    console.log(`Preparing merge attempt ${attempt}/3`);
    git(["fetch", "--prune", "origin"]);
    const baseBeforeValidation = originMainSha();
    rebaseOntoOriginMain(branch);
    validateWorkspace();
    if (hasWorkingTreeChanges()) {
      console.log("Committing automatic line ending normalization changes...");
      git(["add", "-A"]);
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
  validateAgainstMovingMain(branch);
  pushPrAndMerge(branch);
}

function dirSizeBytes(dir) {
  if (!existsSync(dir)) return 0;
  const stats = statSync(dir);
  if (!stats.isDirectory()) return stats.size;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    total += dirSizeBytes(join(dir, entry.name));
  }
  return total;
}

function copyDirectory(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    force: true,
    errorOnExist: false,
  });
}

function removePath(path) {
  if (!existsSync(path)) return;
  try {
    rmSync(path, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 300,
    });
    return;
  } catch (error) {
    const staleParent = resolve(ROOT_DIR, ".tmp", "stale-packaging");
    mkdirSync(staleParent, { recursive: true });
    const stalePath = join(staleParent, `${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      renameSync(path, stalePath);
      console.warn(`Moved undeletable packaging directory aside: ${stalePath}`);
      return;
    } catch {
      throw error;
    }
  }
}

function assertNoPackagedPath(desktopWebDir, relativePath) {
  const fullPath = resolve(desktopWebDir, relativePath);
  if (existsSync(fullPath)) {
    throw new Error(`Packaged Web directory contains forbidden path: ${relativePath}`);
  }
}

export function assertPreparedWebPackage(desktopWebDir) {
  for (const required of ["server.js", "package.json", "node_modules", ".next/static"]) {
    const requiredPath =
      required === "node_modules"
        ? join(desktopWebDir, required)
        : join(desktopWebDir, "apps", "web", required);
    if (!existsSync(requiredPath)) {
      throw new Error(`Prepared Web package is missing ${required}`);
    }
  }
  for (const forbidden of [
    "apps/web/src",
    "apps/web/.turbo",
    "apps/web/.next/cache",
    "apps/web/tsconfig.tsbuildinfo",
  ]) {
    assertNoPackagedPath(desktopWebDir, forbidden);
  }
  const sizeMb = Math.round((dirSizeBytes(desktopWebDir) / 1024 / 1024) * 10) / 10;
  console.log(`Prepared Web package size: ${sizeMb} MB`);
}

export function findLocalElectronRebuildCli(rootDir = ROOT_DIR) {
  const candidates = [
    resolve(
      rootDir,
      "node_modules",
      ".pnpm",
      `@electron+rebuild@${ELECTRON_REBUILD_VERSION}`,
      "node_modules",
      "@electron",
      "rebuild",
      "lib",
      "cli.js",
    ),
    resolve(
      rootDir,
      "apps",
      "desktop",
      "node_modules",
      ".pnpm",
      `@electron+rebuild@${ELECTRON_REBUILD_VERSION}`,
      "node_modules",
      "@electron",
      "rebuild",
      "lib",
      "cli.js",
    ),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function rebuildWebNativeModules(desktopWebDir) {
  let electronVersion = "35.1.4";
  const electronPkgPath = resolve(
    ROOT_DIR,
    "apps",
    "desktop",
    "node_modules",
    "electron",
    "package.json",
  );
  if (existsSync(electronPkgPath)) {
    electronVersion = JSON.parse(readFileSync(electronPkgPath, "utf8")).version;
  }

  console.log(`Rebuilding Web native dependencies for Electron v${electronVersion}...`);
  const args = ["-v", electronVersion, "-m", desktopWebDir];
  const localCli = findLocalElectronRebuildCli();
  if (localCli) {
    run(process.execPath, [localCli, ...args], { cwd: desktopWebDir });
    return;
  }
  pnpmWithRegistryFallback(["dlx", `@electron/rebuild@${ELECTRON_REBUILD_VERSION}`, ...args], {
    cwd: desktopWebDir,
    label: "Rebuild Electron native modules",
  });
}

function prepareWebPackage() {
  const desktopWebDir = resolve(ROOT_DIR, "apps", "desktop", "web");
  console.log(`Preparing production Web package deployment at: ${desktopWebDir}`);

  removePath(desktopWebDir);

  const standaloneDir = resolve(ROOT_DIR, "apps", "web", ".next", "standalone");
  if (!existsSync(join(standaloneDir, "server.js"))) {
    throw new Error("Next standalone output is missing. Run the Web build before packaging.");
  }
  copyDirectory(standaloneDir, desktopWebDir);

  const staticDir = resolve(ROOT_DIR, "apps", "web", ".next", "static");
  copyDirectory(staticDir, join(desktopWebDir, "apps", "web", ".next", "static"));

  const publicDir = resolve(ROOT_DIR, "apps", "web", "public");
  if (existsSync(publicDir)) copyDirectory(publicDir, join(desktopWebDir, "apps", "web", "public"));

  rebuildWebNativeModules(desktopWebDir);
  assertPreparedWebPackage(desktopWebDir);
  console.log("Web package preparation completed.");
}

function packageInstaller() {
  process.env.MARKARTLAND_NO_GIT = "true";
  const desktopWebDir = resolve(ROOT_DIR, "apps", "desktop", "web");
  removePath(desktopWebDir);
  const desktopReleaseDir = resolve(ROOT_DIR, "apps", "desktop", "release");
  removePath(desktopReleaseDir);

  requireCommand("node", "Install Node.js 20 or newer.");
  ensureDependencies();
  ensureElectronInstalled();
  validateWorkspace();
  prepareWebPackage();

  if (process.platform === "darwin") {
    pnpm(["--filter", "@markartland/desktop", "package:mac"]);
    return;
  }
  if (process.platform === "win32") {
    pnpm(["--filter", "@markartland/desktop", "package:win"]);
    return;
  }
  throw new Error("Installer packaging is only supported from macOS or Windows.");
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

async function menu() {
  while (true) {
    printMenu();
    const choice = await ask("\n请选择：");
    const item = MENU.find(([key]) => key === choice);
    if (!item) {
      console.log("未知选项。");
      continue;
    }
    if (!item[2]) return;
    await item[2]();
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
  if (command === "pull-main") return pullLatestMain();
  if (command === "branch") return createWorkBranch(args[0]);
  if (command === "submit-merge") return submitAndMergePr(args.join(" ") || undefined);
  if (command === "package") return packageInstaller();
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
