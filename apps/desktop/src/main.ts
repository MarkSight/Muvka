import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, Menu, app, nativeImage, shell } from "electron";
import { resolveAppIconPath } from "./icon";

/**
 * Electron shell: hosts the Next.js app (the workspace UI + API + agent
 * runtime all live in the Next server). In development it attaches to the
 * already-running dev server; packaged builds spawn `next start`.
 */

const PORT = Number(process.env.MARKARTLAND_PORT ?? 4520);
const DEV = !app.isPackaged;

let server: ChildProcess | null = null;

function appIcon() {
  const iconPath = resolveAppIconPath({
    appPath: app.getAppPath(),
    moduleDir: __dirname,
    exists: existsSync,
  });
  return iconPath ? nativeImage.createFromPath(iconPath) : undefined;
}

function startServer(): void {
  if (DEV) return; // `pnpm dev` runs the Next dev server separately
  const webDir = join(process.resourcesPath, "web");
  server = spawn(
    process.execPath,
    [join(webDir, "node_modules/next/dist/bin/next"), "start", "-p", String(PORT)],
    {
      cwd: webDir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
      stdio: "inherit",
    },
  );
}

function stopServer(): void {
  if (!server || server.killed) return;
  if (process.platform === "win32" && server.pid) {
    spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  server.kill();
}

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/auth/me`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("UI server did not start in time");
}

async function createWindow(): Promise<void> {
  const icon = appIcon();
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: "#101014",
    title: "MarkArtLand",
    ...(icon && !icon.isEmpty() ? { icon } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Only *external* origins open in the system browser. The app's own pages
  // (its markdown renderer marks every link target="_blank") must stay inside
  // the shell — otherwise clicking an in-app link launches a Chrome window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      void win.loadURL(url);
    } else {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  await waitForServer();
  await win.loadURL(`http://127.0.0.1:${PORT}`);
}

/** True for the local Next server's own pages (so they never escape to a browser). */
function isAppUrl(url: string): boolean {
  try {
    const { hostname, port } = new URL(url);
    return (hostname === "127.0.0.1" || hostname === "localhost") && port === String(PORT);
  } catch {
    return false;
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const icon = appIcon();
  if (process.platform === "darwin" && app.dock && icon && !icon.isEmpty()) {
    app.dock.setIcon(icon);
  }
  startServer();
  await createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("quit", () => {
  stopServer();
});
