import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInstallProcess } from "./install-process.mjs";

// User decision 2026-09-20: immutable, no update/reinstall command or version lookup.
export const ELECTRON_VERSION = "44.4.3";
export const ELECTRON_UPDATES_ALLOWED = false;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function electronLayout({
  platform = process.platform,
  arch = process.arch,
  home = homedir(),
  env = process.env,
} = {}) {
  if (!["win32", "darwin", "linux"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new Error(`Unsupported desktop platform: ${platform}/${arch}`);
  }
  const stateRoot =
    platform === "win32"
      ? env.LOCALAPPDATA || join(home, "AppData", "Local")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env.XDG_DATA_HOME || join(home, ".local", "share");
  const root = resolve(stateRoot, "MarkArtLand", "runtimes");
  const dist = join(root, `electron-${ELECTRON_VERSION}-${platform}-${arch}`);
  const relativeExecutable =
    platform === "win32"
      ? "electron.exe"
      : platform === "darwin"
        ? "Electron.app/Contents/MacOS/Electron"
        : "electron";
  return {
    root,
    dist,
    platform,
    arch,
    executable: join(dist, relativeExecutable),
    receipt: join(root, "electron-install.json"),
  };
}

export function probeElectron(executable) {
  const result = spawnSync(
    executable,
    ["-e", "console.log(JSON.stringify({version:process.versions.electron,arch:process.arch}))"],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Pinned Electron cannot execute. Reinstallation is disabled.");
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    throw new Error("Invalid Electron identity. Reinstallation is disabled.");
  }
}

export function requirePreparedElectron({ layout = electronLayout(), probe = probeElectron } = {}) {
  if (!existsSync(layout.receipt))
    throw new Error(
      "Desktop runtime is not prepared. Run desktop:prepare once; startup never downloads it.",
    );
  const receipt = JSON.parse(readFileSync(layout.receipt, "utf8"));
  if (
    receipt.version !== ELECTRON_VERSION ||
    receipt.platform !== layout.platform ||
    receipt.arch !== layout.arch
  ) {
    throw new Error(
      "Desktop runtime identity changed. Upgrades and reinstallation are permanently disabled.",
    );
  }
  if (receipt.status !== "ready" || !existsSync(layout.executable)) {
    throw new Error(
      "First desktop preparation is incomplete or runtime files are missing. Automatic retry/reinstallation is disabled.",
    );
  }
  const identity = probe(layout.executable);
  if (identity.version !== ELECTRON_VERSION || identity.arch !== layout.arch) {
    throw new Error(
      "Desktop runtime version/architecture mismatch. Upgrades and reinstallation are disabled.",
    );
  }
  return layout.executable;
}

export async function prepareElectronOnce({
  layout = electronLayout(),
  runCommand = runInstallProcess,
  probe = probeElectron,
} = {}) {
  if (existsSync(layout.receipt)) return requirePreparedElectron({ layout, probe });
  if (existsSync(layout.dist))
    throw new Error("Unregistered desktop runtime exists; refusing to overwrite or reinstall it.");
  mkdirSync(layout.root, { recursive: true });
  // The durable receipt also serializes concurrent first runs. Never remove it,
  // including after interruption: no later command can silently reinstall.
  writeFileSync(
    layout.receipt,
    JSON.stringify({
      version: ELECTRON_VERSION,
      platform: layout.platform,
      arch: layout.arch,
      status: "preparing",
    }),
    { flag: "wx" },
  );
  const result = await runCommand(
    process.execPath,
    [join(ROOT, "scripts", "prepare-electron-artifact.mjs")],
    {
      cwd: ROOT,
      env: process.env,
      timeoutMs: 240_000,
    },
  );
  if (result.status !== 0 || result.error || result.timedOut || result.cancelled) {
    throw new Error(
      `First Electron preparation did not complete; reinstall is disabled. ${result.error?.message ?? result.stderr ?? "cancelled"}`,
    );
  }
  return requirePreparedElectron({ layout, probe });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "prepare")
    throw new Error("Only first-time 'prepare' is supported; update/reinstall are disabled.");
  prepareElectronOnce()
    .then((executable) => console.log(`DESKTOP_RUNTIME_READY ${executable}`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
