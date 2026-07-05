import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertPreparedWebPackage,
  electronInstallEnv,
  electronInstallState,
  findLocalElectronRebuildCli,
  installShellExitCleanup,
  isRegistryNetworkFailure,
  pnpmArgsWithInstallDefaults,
  pnpmSpawnOptions,
  pnpmWithRegistryFallback,
  pushPrAndMerge,
  quarantineIncompleteNodeModules,
  registryEnv,
  resolvePnpmCommand,
  shouldSkipWebStart,
  terminateProcessTree,
} from "./markartland.mjs";
import { normalizeTrackedTextFileLineEndings } from "./repository-policy.mjs";
import {
  electronBin,
  electronSpawnOptions,
  shouldSuppressElectronStderrLine,
} from "./run-electron.mjs";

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
      args.join(" ") === "/d /s /c corepack --version" &&
      options.shell === false,
  });

  assert.deepEqual(result, [
    "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", "corepack", "pnpm", "install"],
    { shell: false },
  ]);
});

test("keeps direct process execution on macOS and Linux", () => {
  const result = resolvePnpmCommand(["test"], {
    platform: "darwin",
    commandWorks: (command, args, options) =>
      command === "pnpm" && args[0] === "--version" && options.shell === false,
  });

  assert.deepEqual(result, ["pnpm", ["test"], { shell: false }]);
});

test("detects missing Electron install marker", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-electron-"));
  const electronDir = join(rootDir, "apps", "desktop", "node_modules", "electron");
  await mkdir(electronDir, { recursive: true });
  await writeFile(join(electronDir, "install.js"), "");

  assert.deepEqual(electronInstallState(rootDir), {
    installed: false,
    executable: null,
    installScript: join(electronDir, "install.js"),
  });
});

test("treats extracted Electron executable as installed even when path.txt is missing", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-electron-exe-"));
  const electronDir = join(rootDir, "apps", "desktop", "node_modules", "electron");
  const executable = join(electronDir, "dist", "electron.exe");
  await mkdir(join(electronDir, "dist"), { recursive: true });
  await writeFile(join(electronDir, "install.js"), "");
  await writeFile(executable, "");

  assert.deepEqual(electronInstallState(rootDir, "win32"), {
    installed: true,
    executable,
    installScript: join(electronDir, "install.js"),
  });
});

test("suppresses the known macOS Electron IMK wakeup warning only on darwin", () => {
  const line =
    "2026-06-16 18:55:05.076 Electron[41210:24048142] error messaging the mach port for IMKCFRunLoopWakeUpReliable";

  assert.equal(shouldSuppressElectronStderrLine(line, "darwin"), true);
  assert.equal(shouldSuppressElectronStderrLine(line, "win32"), false);
  assert.equal(shouldSuppressElectronStderrLine("real electron failure", "darwin"), false);
});

test("resolves Electron from the invoking package directory", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-run-electron-"));
  const desktopDir = join(rootDir, "apps", "desktop");
  const electronDir = join(desktopDir, "node_modules", "electron");
  await mkdir(electronDir, { recursive: true });
  await writeFile(join(electronDir, "index.js"), "module.exports = '/fake/electron';\n");

  assert.equal(electronBin(desktopDir), "/fake/electron");
});

test("runs Electron from the invoking package directory", () => {
  assert.deepEqual(electronSpawnOptions("/repo/apps/desktop", { MARKARTLAND: "1" }), {
    cwd: "/repo/apps/desktop",
    env: { MARKARTLAND: "1" },
    stdio: ["inherit", "inherit", "pipe"],
  });
});

test("adds system CA support when repairing Electron on Windows", () => {
  const env = electronInstallEnv({ NODE_OPTIONS: "--max-old-space-size=4096" }, "win32");

  assert.match(env.NODE_OPTIONS, /--max-old-space-size=4096/);
  assert.match(env.NODE_OPTIONS, /--use-system-ca/);
});

test("uses paired npm and Electron mirrors for dependency install fallback", () => {
  const env = registryEnv(
    {
      name: "mirror",
      registry: "https://registry.example.test/",
      electronMirror: "https://electron.example.test/",
    },
    { NODE_ENV: "test" },
  );

  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.npm_config_registry, "https://registry.example.test/");
  assert.equal(env.ELECTRON_MIRROR, "https://electron.example.test/");
  assert.equal(env.npm_config_electron_mirror, "https://electron.example.test/");
});

test("adds non-interactive pnpm install purge confirmation default", () => {
  assert.deepEqual(pnpmArgsWithInstallDefaults(["install"]), [
    "install",
    "--config.confirmModulesPurge=false",
  ]);
  assert.deepEqual(pnpmArgsWithInstallDefaults(["install", "--config.confirmModulesPurge=false"]), [
    "install",
    "--config.confirmModulesPurge=false",
  ]);
  assert.deepEqual(pnpmArgsWithInstallDefaults(["build"]), ["build"]);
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

test("switches registry on tarball timeout and cleans incomplete install residue after success", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-install-fallback-"));
  mkdirSync(join(rootDir, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(rootDir, "node_modules", ".pnpm", "partial"), "leftover");

  const calls = [];
  pnpmWithRegistryFallback(["install", "--frozen-lockfile"], {
    cwd: rootDir,
    registries: [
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
});

test("does not switch registry for non-network install failures", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-install-lockfile-"));
  const calls = [];

  assert.throws(
    () =>
      pnpmWithRegistryFallback(["install", "--frozen-lockfile"], {
        cwd: rootDir,
        registries: [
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
    /Install dependencies failed with npmjs mirror|pnpm command failed with npmjs mirror/,
  );
  assert.deepEqual(calls, ["https://registry.npmjs.org/"]);
});

test("quarantines incomplete node_modules and removes stale install artifacts", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-install-cleanup-"));
  mkdirSync(join(rootDir, "node_modules", ".pnpm", ".ignored"), { recursive: true });
  mkdirSync(join(rootDir, ".tmp", "stale-install", "old"), { recursive: true });

  assert.equal(quarantineIncompleteNodeModules({ rootDir, log: () => {} }), true);
  assert.equal(existsSync(join(rootDir, "node_modules")), false);

  const removed = cleanupStaleInstallArtifacts({ rootDir, log: () => {} });
  assert.ok(removed.some((path) => path.endsWith(join(".tmp", "stale-install"))));
  assert.equal(existsSync(join(rootDir, ".tmp", "stale-install")), false);
});

test("does not duplicate the system CA flag for Electron repair", () => {
  const env = electronInstallEnv({ NODE_OPTIONS: "--use-system-ca" }, "win32");

  assert.equal(env.NODE_OPTIONS, "--use-system-ca");
});

test("skips starting the web server when the health endpoint is already available", async () => {
  assert.equal(
    await shouldSkipWebStart({
      fetchImpl: async () => ({ ok: true }),
      log: () => {},
    }),
    true,
  );
});

test("starts the web server when the health endpoint is unavailable", async () => {
  assert.equal(
    await shouldSkipWebStart({
      fetchImpl: async () => {
        throw new Error("not listening");
      },
      log: () => {},
    }),
    false,
  );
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
    ["gh", ["pr", "merge", "work/test", "--squash"], undefined],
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
    log: (message) => events.push(["log", message]),
  });

  assert.deepEqual(events.slice(4, 6), [
    [
      "git",
      ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/work/test"],
      { capture: true, allowFailure: true },
    ],
    ["git", ["push", "origin", "--delete", "work/test"], { capture: true, allowFailure: true }],
  ]);
});

test("normalizes tracked text files to the repository line-ending policy", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "markartland-eol-"));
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
