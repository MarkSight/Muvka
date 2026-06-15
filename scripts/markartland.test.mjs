import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { electronInstallState, resolvePnpmCommand } from "./markartland.mjs";

test("uses pnpm.cmd on Windows when only the command shim is available", () => {
  const result = resolvePnpmCommand(["test"], {
    platform: "win32",
    commandWorks: (command, _args, options) => command === "pnpm" && options.shell === true,
  });

  assert.deepEqual(result, ["pnpm", ["test"], { shell: true }]);
});

test("uses corepack.cmd on Windows when pnpm is missing", () => {
  const result = resolvePnpmCommand(["install"], {
    platform: "win32",
    commandWorks: (command, args, options) =>
      command === "corepack" && args[0] === "--version" && options.shell === true,
  });

  assert.deepEqual(result, ["corepack", ["pnpm", "install"], { shell: true }]);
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
    installScript: join(electronDir, "install.js"),
  });
});
