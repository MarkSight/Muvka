/**
 * 桌面窗口的 Electron 主进程：开一个单实例窗口，窗口背后是独立 Node 进程里的本地服务。
 *
 * 进程角色：Electron main。调用方是启动器 `node scripts/muvka.mjs start-desktop`
 * （已准备的 Electron 二进制加载本文件），打包版由便携外壳直接启动。
 * 数据通道：本进程 spawn `scripts/desktop-runtime.mjs`（stdio 第 4 个 fd 走 IPC）→
 * 收到 `ready` 后把窗口指向它给的 origin；窗口关闭时先断开 IPC，让后端自己收尾。
 * 边界：不安装、不下载、不修复任何运行时；Electron 未准备时由启动器改走浏览器壳。
 * 平台差异：只有 Windows 设 AppUserModelId 与窗口图标（任务栏分组用），子进程的 Node 可执行文件
 * 在 Windows 上是 `node.exe`、macOS/Linux 上是 `node`，且后端 spawn 关掉控制台窗口。
 * 被 `scripts/runtime-dependency-policy.test.mjs` 按源码文本扫描：窗口菜单必须保持关闭，
 * 且启动入口不得出现 Electron 的自下载或更新入口。
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Menu, app, dialog, shell } from "electron";
import { ELECTRON_VERSION } from "./electron-runtime.mjs";
import { decideNavigation, decidePermission, resolveRuntimeLayout } from "./runtime-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 打包后带上随包 Node（宿主文件系统路径 `resources/node/node[.exe]`）；开发态用启动器
// 注入的 `MUVKA_RUNTIME_NODE`。后端必须是这个独立 Node，不能用 Electron 自己。
const node = app.isPackaged
  ? join(process.resourcesPath, "node", process.platform === "win32" ? "node.exe" : "node")
  : process.env.MUVKA_RUNTIME_NODE;
// 自动化验证的结果文件路径：设置后进入 smoke 模式——不显示窗口、不弹错误框，改把结果与截图写盘。
const smokePath = process.env.MUVKA_DESKTOP_SMOKE_RESULT;
const layout = resolveRuntimeLayout({ root });
app.setName("Muvka");
// 桌面 profile 放在 data root 下，与浏览器壳共用同一份数据；data root 的判定只由 runtime-host 负责。
app.setPath("userData", join(layout.dataRoot, "desktop-profile"));
if (process.platform === "win32") app.setAppUserModelId("land.muvka.app");
// 开发态 Electron 没有带 AUMId 的开始菜单快捷方式，Windows 会静默丢弃 toast（打包版由便携包
// 归因）。这里幂等写一个仅用于通知归因的快捷方式：目标同启动命令，失败不影响启动
// （toast 回到今天的静默不可见，已登记 launcher 规则「已知限制」）。
if (process.platform === "win32" && !app.isPackaged && !smokePath) {
  try {
    shell.writeShortcutLink(
      join(
        app.getPath("appData"),
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Muvka (dev toast attribution).lnk",
      ),
      "create",
      {
        target: process.execPath,
        args: `"${join(root, "scripts", "desktop-main.mjs")}"`,
        description: "Muvka development notification attribution",
        appUserModelId: "land.muvka.app",
      },
    );
  } catch {
    // 快捷方式写不进去只影响 toast 显示，不做任何恢复动作（不下载、不修复）。
  }
}
let window;
let backend;
let origin;
let closing = false;
let backendReadyTimer;

/**
 * 把启动失败报给用户并退出应用。
 *
 * smoke 模式下写 `{ ok: false, message }` 到结果文件（自动化读取），否则弹错误框。
 * 退出流程已开始（`closing`）时直接返回，避免退出中再弹第二个框。
 */
function fail(message) {
  if (closing) return;
  if (smokePath) writeFileSync(smokePath, JSON.stringify({ ok: false, message }));
  else dialog.showErrorBox("幕咔启动失败", message);
  app.quit();
}

/**
 * 把主窗口带到前台：最小化时先恢复，再 show + focus。
 * 第二次启动（`second-instance`）与 macOS 点 Dock 图标（`activate`）都靠它。
 */
function focus() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * 启动桌面工作区：校验运行环境、建窗口、拉起后端、等就绪后载入页面。
 *
 * 前置条件：smoke 模式必须显式指定 `MUVKA_DATA_DIR`（隔离的 data root），
 * 否则会写到真实用户数据上。任一前置条件不满足就抛错，由调用方交给 {@link fail}。
 * 副作用：创建 BrowserWindow，spawn 一个常驻后端子进程；失败时同样走 {@link fail}。
 */
async function openWorkspace() {
  if (smokePath && !process.env.MUVKA_DATA_DIR)
    throw new Error("Desktop smoke checks require an explicit isolated Data Root.");
  if (!node || !existsSync(node))
    throw new Error("Standalone Node runtime is missing; startup will not install it.");
  if (process.versions.electron !== ELECTRON_VERSION)
    throw new Error(`Only Electron ${ELECTRON_VERSION} is allowed`);
  const icon = join(root, "apps", "web", "public", "favicon.ico");
  // 初始窗口 1440×900、最小 1000×650（单位 px）；深色底色减少页面加载前的白屏闪烁。
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    title: "Muvka",
    backgroundColor: "#101014",
    show: !smokePath,
    autoHideMenuBar: true,
    ...(process.platform === "win32" && existsSync(icon) ? { icon } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.setMenu(null);
  // 等首帧渲染完再显示，避免出现空白窗口；smoke 模式始终不显示。
  window.once("ready-to-show", () => {
    if (!smokePath) focus();
  });
  Menu.setApplicationMenu(null);
  // 站内 URL 留在窗口里，http/https/mailto 交给系统浏览器，其他协议（file: 等）直接拒绝。
  const navigate = (url) => {
    const decision = decideNavigation(url, origin);
    if (decision === "app") window.loadURL(url).catch((error) => fail(error.message));
    else if (decision === "external")
      shell.openExternal(url).catch((error) => console.error(error.message));
  };
  // Electron(Windows) 在窗口最小化 / 被遮挡时页面的 visibilityState 与 hasFocus 都不翻转
  // （2026-11-06 桌面冒烟实证，enable-features 也救不回），通知的 isWindowInactive 两个信号
  // 永远不成立。主进程知道真实窗口状态，经 executeJavaScript 派发自定义事件同步给页面
  // （与 smoke 模式同一机制，不新增 preload / IPC 通道）；浏览器壳没有这些事件，走原信号。
  const syncWindowVisibility = (active) => {
    if (!window || window.isDestroyed()) return;
    void window.webContents
      .executeJavaScript(
        `window.dispatchEvent(new CustomEvent("muvka:window-visibility", { detail: { active: ${active ? "true" : "false"} } }))`,
      )
      .catch(() => {});
  };
  for (const [event, active] of [
    ["minimize", false],
    ["restore", true],
    ["blur", false],
    ["focus", true],
    ["hide", false],
    ["show", true],
  ]) {
    window.on(event, () => syncWindowVisibility(active));
  }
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
  // 只放行本窗口 origin 的系统通知与纯音频采集（语音输入），摄像头等其余权限一律不批；
  // 请求与查询两个处理器共用 decidePermission，origin 未就绪时 fail-closed。
  window.webContents.session.setPermissionRequestHandler(
    (_contents, permission, callback, details) =>
      callback(decidePermission(permission, details?.requestingUrl, origin, details)),
  );
  window.webContents.session.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin, details) =>
      decidePermission(permission, details?.requestingUrl ?? requestingOrigin, origin, details),
  );
  window.webContents.on("render-process-gone", (_event, details) =>
    fail(`Window process exited: ${details.reason}`),
  );
  // 后端强制绑回环：桌面壳只服务本机，不继承外部环境里可能设成 0.0.0.0 的 MUVKA_HOST。
  // 清掉 ELECTRON_RUN_AS_NODE，防止该标记随环境传给子进程；后端要求自己是普通 Node。
  const env = { ...process.env, MUVKA_RUNTIME_NODE: node, MUVKA_HOST: "127.0.0.1" };
  Reflect.deleteProperty(env, "ELECTRON_RUN_AS_NODE");
  backend = spawn(node, [join(root, "scripts", "desktop-runtime.mjs")], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  // 只留 stderr 末尾一段用于报错，避免长跑后日志无限堆积。
  let errors = "";
  backend.stderr.on("data", (chunk) => {
    errors = (errors + chunk).slice(-4000);
  });
  backend.once("error", (error) => fail(error.message));
  backend.once("exit", (code) => {
    clearTimeout(backendReadyTimer);
    if (!closing) fail(`Local runtime exited (${code}). ${errors}`);
  });
  // 60 秒是后端冷启动（含首轮 Next server 起停）的预算；超时按启动失败处理。
  backendReadyTimer = setTimeout(() => fail(`Local runtime startup timed out. ${errors}`), 60_000);
  backend.on("message", async (message) => {
    if (closing) return;
    if (message.type === "error") return fail(message.message);
    if (message.type !== "ready" || origin) return;
    // 后端只允许回环 http origin，防止把窗口带到别的地址。
    const url = new URL(message.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
      return fail("Invalid local runtime origin");
    origin = url.origin;
    clearTimeout(backendReadyTimer);
    try {
      await window.loadURL(origin);
      if (!smokePath) focus();
      if (smokePath) {
        // smoke：在页面里注册一个随机账号并校验登录态、标题与 window.require 未暴露，
        // 然后写结果 JSON 与整页截图，最后直接退出。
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

// 只允许一个桌面实例：第二个进程拿不到锁就直接退出，并把已有窗口带到前台。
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
  // 先断开 IPC 让后端按「桌面已关闭」收尾并停掉本地服务，等它退出后再真正退出；
  // 后端已经断开时没有可等的对象，直接放行。
  if (backend?.connected) {
    event.preventDefault();
    backend.once("exit", () => app.quit());
    backend.disconnect();
  }
});
