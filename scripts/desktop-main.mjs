import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Menu, app, dialog, shell } from "electron";
import { ELECTRON_VERSION } from "./electron-runtime.mjs";
import { decideNavigation, resolveRuntimeLayout } from "./runtime-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = app.isPackaged
  ? join(process.resourcesPath, "node", process.platform === "win32" ? "node.exe" : "node")
  : process.env.MARKARTLAND_RUNTIME_NODE;
const smokePath = process.env.MARKARTLAND_DESKTOP_SMOKE_RESULT;
const layout = resolveRuntimeLayout({ root });
app.setName("MarkArtLand");
app.setPath("userData", join(layout.dataRoot, "desktop-profile"));
if (process.platform === "win32") app.setAppUserModelId("land.markart.app");
let window;
let backend;
let origin;
let closing = false;
let backendReadyTimer;

function fail(message) {
  if (closing) return;
  if (smokePath) writeFileSync(smokePath, JSON.stringify({ ok: false, message }));
  else dialog.showErrorBox("MarkArtLand 启动失败", message);
  app.quit();
}

function focus() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

async function openWorkspace() {
  if (smokePath && !process.env.MARKARTLAND_DATA_DIR)
    throw new Error("Desktop smoke checks require an explicit isolated Data Root.");
  if (!node || !existsSync(node))
    throw new Error("Standalone Node runtime is missing; startup will not install it.");
  if (process.versions.electron !== ELECTRON_VERSION)
    throw new Error(`Only Electron ${ELECTRON_VERSION} is allowed`);
  const icon = join(root, "apps", "web", "public", "favicon.ico");
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    title: "MarkArtLand",
    backgroundColor: "#101014",
    show: !smokePath,
    ...(process.platform === "win32" && existsSync(icon) ? { icon } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.once("ready-to-show", () => {
    if (!smokePath) focus();
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );
  const navigate = (url) => {
    const decision = decideNavigation(url, origin);
    if (decision === "app") window.loadURL(url).catch((error) => fail(error.message));
    else if (decision === "external")
      shell.openExternal(url).catch((error) => console.error(error.message));
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    navigate(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (decideNavigation(url, origin) === "app") return;
    event.preventDefault();
    navigate(url);
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (decideNavigation(url, origin) !== "app") event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.on("render-process-gone", (_event, details) =>
    fail(`Window process exited: ${details.reason}`),
  );
  const env = { ...process.env, MARKARTLAND_RUNTIME_NODE: node, MARKARTLAND_HOST: "127.0.0.1" };
  Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
  backend = spawn(node, [join(root, "scripts", "desktop-runtime.mjs")], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  backend.stderr.on("data", (chunk) => {
    errors = (errors + chunk).slice(-4000);
  });
  backend.once("error", (error) => fail(error.message));
  backend.once("exit", (code) => {
    clearTimeout(backendReadyTimer);
    if (!closing) fail(`Local runtime exited (${code}). ${errors}`);
  });
  backendReadyTimer = setTimeout(() => fail(`Local runtime startup timed out. ${errors}`), 60_000);
  backend.on("message", async (message) => {
    if (closing) return;
    if (message.type === "error") return fail(message.message);
    if (message.type !== "ready" || origin) return;
    const url = new URL(message.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
      return fail("Invalid local runtime origin");
    origin = url.origin;
    clearTimeout(backendReadyTimer);
    try {
      await window.loadURL(origin);
      if (!smokePath) focus();
      if (smokePath) {
        const result = await window.webContents.executeJavaScript(
          `(async () => {
            const account = { name: 'desktop-smoke-' + crypto.randomUUID(), password: crypto.randomUUID() };
            const register = await fetch('/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(account) });
            const login = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(account) });
            const me = await fetch('/api/auth/me');
            const data = await me.json();
            return { title: document.title, register: register.status, login: login.status, status: me.status, authenticated: data.user?.name === account.name, nodeExposed: typeof window.require !== 'undefined' };
          })()`,
        );
        writeFileSync(
          smokePath,
          JSON.stringify({
            ok:
              result.register === 201 &&
              result.login === 200 &&
              result.authenticated &&
              !result.nodeExposed,
            version: process.versions.electron,
            origin,
            ...result,
          }),
        );
        await window.loadURL(origin);
        const screenshot = await window.webContents.capturePage();
        writeFileSync(`${smokePath}.png`, screenshot.toPNG());
        app.quit();
      }
    } catch (error) {
      fail(error.message);
    }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", focus);
  app
    .whenReady()
    .then(openWorkspace)
    .catch((error) => fail(error.message));
  app.on("activate", focus);
}
app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (closing) return;
  closing = true;
  clearTimeout(backendReadyTimer);
  if (backend?.connected) {
    event.preventDefault();
    backend.once("exit", () => app.quit());
    backend.disconnect();
  }
});
