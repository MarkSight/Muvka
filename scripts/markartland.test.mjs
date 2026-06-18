import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  electronInstallEnv,
  electronInstallState,
  installShellExitCleanup,
  pnpmSpawnOptions,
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
