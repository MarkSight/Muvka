import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { BrowserWindow, Menu, app, nativeImage, shell } from "electron";
import { configureDesktopAppIdentity } from "./appIdentity";
import { resolveAppIconPath } from "./icon";
import { decideDesktopNavigation } from "./navigationPolicy";
import { packagedServerCommand } from "./serverCommand";

/**
 * Electron shell: hosts the Next.js app (the workspace UI + API + agent
 * runtime all live in the Next server). In development it attaches to the
 * already-running dev server; packaged builds spawn `next start` over the
 * bundled web runtime (staged into Resources/web by scripts/stage-desktop-web.mjs).
 */

const PORT = Number(process.env.MARKARTLAND_PORT ?? 4520);
const DEV = !app.isPackaged;

let server: ChildProcess | null = null;
let serverError = "";

configureDesktopAppIdentity(app);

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
  const command = packagedServerCommand({
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    port: PORT,
  });
  server = spawn(command.command, command.args, {
    cwd: command.cwd,
    env: command.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (chunk) => {
    process.stdout.write(chunk);
  });
  server.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    serverError = `${serverError}${text}`.slice(-4000);
    process.stderr.write(chunk);
  });
  server.on("error", (error) => {
    serverError = error.message;
  });
  server.on("exit", (code, signal) => {
    if (code || signal) {
      serverError = serverError || `UI server exited (${signal ?? code})`;
    }
  });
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
    if (server && server.exitCode !== null) {
      throw new Error(serverError || `UI server exited with code ${server.exitCode}`);
    }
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

function errorHtml(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = serverError.trim();
  const escaped = (value: string) =>
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>MarkArtLand startup error</title>
    <style>
      body { margin: 0; padding: 32px; background: #101014; color: #f5f5f5; font-family: Segoe UI, sans-serif; }
      pre { white-space: pre-wrap; background: #1f1f27; padding: 16px; border-radius: 8px; }
    </style>
  </head>
  <body>
    <h1>MarkArtLand 启动失败</h1>
    <p>${escaped(message)}</p>
    ${details ? `<pre>${escaped(details)}</pre>` : ""}
  </body>
</html>`;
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
    const decision = decideDesktopNavigation(url, PORT);
    if (decision === "app") {
      win.loadURL(url).catch((error) => console.error("loadURL failed:", error));
    } else if (decision === "external") {
      shell.openExternal(url).catch((error) => console.error("openExternal failed:", error));
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    const decision = decideDesktopNavigation(url, PORT);
    if (decision === "app") return;
    event.preventDefault();
    if (decision === "external") {
      shell.openExternal(url).catch((error) => console.error("openExternal failed:", error));
    }
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (decideDesktopNavigation(url, PORT) !== "app") event.preventDefault();
  });
  win.webContents.session.setPermissionCheckHandler(() => false);
  win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  try {
    await waitForServer();
    await win.loadURL(`http://127.0.0.1:${PORT}`);
  } catch (error) {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(errorHtml(error))}`);
  }
}

app
  .whenReady()
  .then(async () => {
    Menu.setApplicationMenu(null);
    const icon = appIcon();
    if (process.platform === "darwin" && app.dock && icon && !icon.isEmpty()) {
      app.dock.setIcon(icon);
    }
    startServer();
    await createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow().catch((error) => console.error("createWindow failed:", error));
      }
    });
  })
  .catch((error) => {
    console.error(error);
    app.quit();
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("quit", () => {
  stopServer();
});
