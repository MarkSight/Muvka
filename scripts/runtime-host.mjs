#!/usr/bin/env node
/**
 * 本地运行时宿主：起一个 `next start` 子进程、把 Data Root 与锁管起来，并保证重复打开是幂等的。
 *
 * 进程角色：宿主（runtime host）。两条调用路径——命令行 `node scripts/runtime-host.mjs start [port]`
 * 与 `stop`；桌面壳与便携启动器 import 本模块，用 `resolveRuntimeLayout` + `acquireRuntimeInstance`
 * + `startRuntime` 复用同一套布局与锁，不各自起服务。
 *
 * 数据通道（D-026）：Data Root 优先级 `MUVKA_DATA_DIR` > bootstrap 配置的 `dataRoot` >
 * `~/.muvka`；锁与日志都写在 Data Root 下（`runtime-host.json`、`logs/runtime-host.log`），
 * 所以同一个 Data Root 才共享同一份运行状态。
 *
 * 不变量：
 *   1. 同一 Data Root 同时只有一个服务：靠锁文件的原子创建（`wx`）做跨进程预留；
 *   2. 复用前必须证明对方是本产品且 token 一致，绝不接管或杀掉说不清身份的活动进程；
 *   3. 健康探测与对外 origin 固定 `127.0.0.1`，只有子进程的绑定地址跟随 `MUVKA_HOST`
 *      （远端部署用），探测永远打在本机。
 *
 * 平台差异：Windows 用 `taskkill /T /F` 停进程树（Node 的 SIGTERM 杀不掉 `next start` 派生的子进程），
 * 其他平台发 SIGTERM；`windowsHide` 只管 Windows 是否弹控制台窗口。两边分别处理过。
 *
 * 被 `scripts/runtime-host.test.mjs` 与 `scripts/security-policy.test.mjs` 按源码文本扫描：
 * 必须保留 `LOOPBACK = "127.0.0.1"` 与 `MUVKA_RUNTIME_TOKEN` 字面量；`scripts/runtime-dependency-policy.test.mjs`
 * 还要求本文件不引入桌面壳专用的运行时依赖（宿主服务不得自带桌面壳）。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT = "muvka";
const LOOPBACK = "127.0.0.1";
const DEFAULT_PORT = 4520;
const START_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 5_000;
/** 第二次启动最多等先启动那次多久（对方可能还在构建）。 */
const STARTUP_WAIT_MS = 10 * 60_000;
const STARTUP_POLL_MS = 500;
const HEALTH_ATTEMPTS = 3;
/** 已预留但还没健康的锁用这个占位 token（见 `reserveRuntimeLock`）。 */
const STARTING_TOKEN = "starting";
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

/**
 * 把主目录下改名前的 Data Root 与引导配置迁到新名字。
 *
 * 只在没有显式 `MUVKA_DATA_DIR` / `MUVKA_BOOTSTRAP_CONFIG` 时调用；目录被占用或改名失败时
 * 保留旧目录，由调用方继续使用它，下次启动再试。路径计算和 web 侧 `dataRoot.ts` 保持同一顺序。
 */
export function migrateLegacyHomeLayout({ home = homedir() } = {}) {
  const legacyDir = join(home, ".markartland");
  const dataDir = join(home, ".muvka");
  const legacyBootstrap = join(home, ".markartland-bootstrap.json");
  const bootstrap = join(home, ".muvka-bootstrap.json");
  if (existsSync(bootstrap)) return;
  const moveDefaultDir = () => {
    if (existsSync(dataDir) || !existsSync(legacyDir)) return true;
    try {
      renameSync(legacyDir, dataDir);
      return true;
    } catch {
      return false;
    }
  };
  if (!existsSync(legacyBootstrap)) {
    moveDefaultDir();
    return;
  }
  let config = null;
  try {
    config = JSON.parse(readFileSync(legacyBootstrap, "utf8"));
  } catch {}
  if (!config) {
    try {
      renameSync(legacyBootstrap, bootstrap);
    } catch {}
    return;
  }
  if (!moveDefaultDir()) return;
  if (config.dataRoot && resolve(config.dataRoot) === resolve(legacyDir) && existsSync(dataDir)) {
    config.dataRoot = dataDir;
  }
  try {
    writeFileSync(bootstrap, JSON.stringify(config, null, 2), "utf8");
    rmSync(legacyBootstrap, { force: true });
  } catch {}
}

/**
 * 解析运行布局：Data Root、web 目录、node 可执行文件、next 入口与锁/日志路径。
 *
 * Data Root 优先级：`MUVKA_DATA_DIR` > bootstrap 配置文件的 `dataRoot` > `~/.muvka`。
 * bootstrap 文件路径可用 `MUVKA_BOOTSTRAP_CONFIG` 覆盖；文件缺失、JSON 坏了或 `dataRoot` 不是
 * 非空字符串都按「没配置」处理，不阻断启动。`webDir`/`node` 也允许环境变量覆盖（便携包用它们
 * 指向 `app/apps/web` 与包内自带的 node）。路径都是宿主文件系统路径。
 */
export function resolveRuntimeLayout({ root = ROOT, env = process.env, home = homedir() } = {}) {
  if (!env.MUVKA_DATA_DIR?.trim() && !env.MUVKA_BOOTSTRAP_CONFIG?.trim()) {
    migrateLegacyHomeLayout({ home });
  }
  const bootstrap = env.MUVKA_BOOTSTRAP_CONFIG || join(home, ".muvka-bootstrap.json");
  let configuredDataRoot = null;
  try {
    const parsed = JSON.parse(readFileSync(bootstrap, "utf8"));
    configuredDataRoot =
      typeof parsed.dataRoot === "string" && parsed.dataRoot.trim() ? parsed.dataRoot : null;
  } catch {}
  let dataRoot = resolve(env.MUVKA_DATA_DIR || configuredDataRoot || join(home, ".muvka"));
  const legacyDir = join(home, ".markartland");
  // 迁移失败时旧目录还在：继续用它，不能在旧数据旁边新建一个空目录。
  if (!env.MUVKA_DATA_DIR?.trim() && !configuredDataRoot && !existsSync(dataRoot)) {
    if (existsSync(legacyDir)) dataRoot = resolve(legacyDir);
  }
  const webDir = resolve(env.MUVKA_RUNTIME_WEB_DIR || join(root, "apps", "web"));
  return {
    root,
    dataRoot,
    webDir,
    node: env.MUVKA_RUNTIME_NODE || process.execPath,
    nextBin: join(webDir, "node_modules", "next", "dist", "bin", "next"),
    lockPath: join(dataRoot, "runtime-host.json"),
    logPath: join(dataRoot, "logs", "runtime-host.log"),
  };
}

/**
 * 桌面壳的导航策略：同 origin 的地址留在应用内，常见外链协议交给系统浏览器，其余拒绝。
 *
 * 返回 `"app"` / `"external"` / `"deny"`。`localhost:4520` 与 `127.0.0.1:4520` 是两个 origin，
 * 所以地址栏里换写法也会被判为外部；解析失败一律 `deny`，不给未知协议放行。
 */
export function decideNavigation(url, origin) {
  try {
    const parsed = new URL(url);
    if (parsed.origin === origin) return "app";
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? "external" : "deny";
  } catch {
    return "deny";
  }
}

/**
 * 桌面壳的权限策略（fail-closed）：只放行本窗口 origin 的系统通知与纯音频采集，其余一律拒绝。
 *
 * `requestingUrlOrOrigin` 是 Electron 给出的请求方地址（请求处理器的 `details.requestingUrl`、
 * 查询处理器的 `requestingOrigin`），只比较解析后的 origin，路径不影响判定。
 * `details` 同时兼容请求处理器的 `mediaTypes` 数组与查询处理器的单数 `mediaType`；两者都缺失、
 * 为空、含视频或未知类型都拒绝，所以摄像头与音视频混合请求不会被放行。
 * `origin` 是后端就绪后窗口加载的 origin；未就绪（空值）或请求方 URL 解析失败一律拒绝。
 */
export function decidePermission(permission, requestingUrlOrOrigin, origin, details) {
  try {
    if (!origin || !requestingUrlOrOrigin) return false;
    if (new URL(requestingUrlOrOrigin).origin !== origin) return false;
  } catch {
    return false;
  }
  if (permission === "notifications") return true;
  if (permission !== "media") return false;
  const types = Array.isArray(details?.mediaTypes)
    ? details.mediaTypes
    : details?.mediaType
      ? [details.mediaType]
      : [];
  return types.length > 0 && types.every((type) => type === "audio");
}

/**
 * 读锁文件；只有文件不存在才返回 null，无法识别的现存锁必须中止启动并保留原样。
 *
 * 不能把产品不符、损坏或读取失败当作没有锁，否则原子预约会不断遇到 EEXIST 并饿死事件循环。
 */
function readLock(layout) {
  let contents;
  try {
    contents = readFileSync(layout.lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(
      `Cannot read runtime lock: ${layout.lockPath}. Check its permissions and close any running app before retrying.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch {}
  if (
    parsed?.product === PRODUCT &&
    typeof parsed.pid === "number" &&
    typeof parsed.port === "number"
  ) {
    return parsed;
  }
  throw new Error(
    `Unrecognized or damaged runtime lock: ${layout.lockPath}. Close any running app, then back up and move this lock before retrying.`,
  );
}

/** 用 signal 0 探测进程是否还在；`ESRCH` 之外的错误（如权限）也按不在处理。 */
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测一次健康接口，确认是本产品、版本一致且 token 一致；任何不满足返回 `null`。
 *
 * 5 秒超时，`next start` 刚起时可能还没监听，所以返回 `null` 是「还没好」而不是「失败」。
 * 这是新建实例等待自己服务就绪时用的严格判定（版本必须相等）。
 */
async function requestHealth(port, token, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`http://${LOOPBACK}:${port}/api/runtime/health`, {
      headers: { "x-muvka-runtime-token": token },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.product === PRODUCT && body?.version === VERSION && body?.token === token
      ? body
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 复用前的身份探测：锁里的进程必须以本产品身份回应，且 token 与锁一致。
 *
 * 版本不同不阻止复用——跑着的是用户正在用的会话（可能刚构建过旧版本），调用方只把它标记
 * 为 stale 交给上层提示，不因此启动失败。首次答复可能慢，最多重试 `HEALTH_ATTEMPTS` 次。
 */
async function probeIdentity(port, token, fetchImpl, sleep) {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`http://${LOOPBACK}:${port}/api/runtime/health`, {
        headers: { "x-muvka-runtime-token": token },
        signal: controller.signal,
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.product === PRODUCT && body?.token === token) return body;
      }
    } catch {
      // 还没答复，下面会重试。
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < HEALTH_ATTEMPTS - 1) await sleep(STARTUP_POLL_MS);
  }
  return null;
}

const defaultSleep = (ms) => new Promise((resolveDone) => setTimeout(resolveDone, ms));

/**
 * 找出这个 Data Root 下可以复用的服务；打开两次必须幂等：已有服务就复用，既不重建
 * （重建会覆盖活服务的 `.next`）也不报错。
 *   - 锁属主健康 → `{ kind: "reused", stale }`（`stale` 表示它在跑旧版本）；
 *   - 另一个启动还在进行中（占位锁，锁里的 pid 是活着的启动进程）→ 等它完成
 *     （可能正在构建）再复用结果；
 *   - 锁属主已死 → 删锁并返回 `null`（让调用方新建）；
 *   - 活进程但证明不了产品身份 → 抛错（绝不接管或杀掉说不清身份的进程）。
 *
 * `waitMs` 只在等「另一个启动」时生效；超时抛错让用户稍后重试，不静默新建第二个服务。
 * `onWait` 在第一次真正开始等待时回调一次，供界面提示。
 */
export async function findReusableRuntime(
  layout,
  {
    fetchImpl = fetch,
    sleep = defaultSleep,
    waitMs = STARTUP_WAIT_MS,
    now = Date.now,
    onWait = () => {},
  } = {},
) {
  const deadline = now() + waitMs;
  let announced = false;
  for (;;) {
    const locked = readLock(layout);
    if (!locked) return null;
    if (!processExists(locked.pid)) {
      rmSync(layout.lockPath, { force: true });
      return null;
    }
    if (locked.token === STARTING_TOKEN) {
      if (now() >= deadline) {
        throw new Error("Another Muvka launch is still starting; try again once it is ready");
      }
      if (!announced) {
        announced = true;
        onWait();
      }
      await sleep(STARTUP_POLL_MS);
      continue;
    }
    const health = await probeIdentity(locked.port, locked.token, fetchImpl, sleep);
    if (health) return { kind: "reused", ...locked, stale: health.version !== VERSION };
    throw new Error("Runtime lock belongs to a live process that does not prove product identity");
  }
}

/**
 * 只读的「有实例正在服务吗」判定，给构建路径做避让用；见
 * docs/designs/2026-10-09-build-avoid-serving-instance.md。
 *
 * 比 {@link findReusableRuntime} 宽松：不探健康接口、不校验 token、死锁不清理、身份不明不抛错。
 * 构建避让宁可错判（多写一个隔离目录，无副作用）不可漏判（覆盖服务中的 `.next`）。
 * 返回锁对象；无锁、锁损坏或锁内 pid 已死返回 `null`。
 */
export function findServingRuntimeLock(layout) {
  try {
    const locked = readLock(layout);
    if (!locked) return null;
    return processExists(locked.pid) ? locked : null;
  } catch {
    // 构建避让沿用宽松只读契约，启动入口才负责报告无效锁。
    return null;
  }
}

/** 试占一下端口就能判断是否空闲：绑定成功立即关闭，不碰别人的监听。 */
async function isPortAvailable(port) {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.once("error", () => resolveAvailable(false));
    server.listen({ host: LOOPBACK, port }, () => server.close(() => resolveAvailable(true)));
  });
}

/**
 * 优先用调用方给的端口；被占用时向系统要一个空闲端口（`port: 0`）。
 *
 * 只探测/绑定回环地址：服务本身可能绑到 `MUVKA_HOST`，但端口冲突判断只关心本机。
 */
async function choosePort(preferredPort) {
  if (await isPortAvailable(preferredPort)) return preferredPort;
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: LOOPBACK, port: 0 }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

/**
 * 用 `wx` 原子创建一个「正在启动」的占位锁，占住这个 Data Root。
 *
 * 锁已存在时 `openSync` 抛 `EEXIST`，由调用方决定是等待还是失败；写进 pid 是为了让后来者能
 * 判断预留者是否还活着。写占位内容用文件描述符而不是路径，避免中间态被别的进程读到半截。
 */
function reserveRuntimeLock(layout) {
  const fd = openSync(layout.lockPath, "wx");
  try {
    writeFileSync(
      fd,
      JSON.stringify({ product: PRODUCT, pid: process.pid, port: 0, token: STARTING_TOKEN }),
      "utf8",
    );
  } finally {
    // 描述符在 spawn 子进程前就关掉；跨进程的预约凭证是文件本身，不是打开的描述符。
    closeSync(fd);
  }
}

/**
 * 取得一个可用的运行实例：先尝试复用，否则预留锁并给出新实例描述（还没起进程）。
 *
 * 返回的 `kind` 是 `reused`（已有服务）或 `new`（`pid` 为 null，端口与 token 已定）。
 * 检查与预留之间可能被别的启动抢先（`EEXIST`），此时回到循环开头等待并复用对方的结果。
 * 调用方拿到 `new` 后若决定不启动（构建失败等），必须调用 `releaseRuntimeReservation` 释放。
 */
export async function acquireRuntimeInstance(
  layout,
  { port = DEFAULT_PORT, fetchImpl = fetch, sleep = defaultSleep, waitMs, onWait } = {},
) {
  mkdirSync(layout.dataRoot, { recursive: true });
  for (;;) {
    const reusable = await findReusableRuntime(layout, { fetchImpl, sleep, waitMs, onWait });
    if (reusable) return reusable;
    try {
      reserveRuntimeLock(layout);
    } catch (error) {
      // 检查与预留之间被别的启动抢了：等它起完并复用它的服务，而不是直接失败。
      if (error?.code === "EEXIST") continue;
      throw error;
    }
    return {
      kind: "new",
      pid: null,
      port: await choosePort(port),
      token: randomBytes(24).toString("hex"),
    };
  }
}

/**
 * 释放本进程预留但不会启动的锁（例如构建失败）。
 *
 * 只在自己还是那个占位锁的属主时删除，避免误删已经被 `startRuntime` 换成正式锁的文件；
 * 复用实例（`kind !== "new"`）不碰锁。
 */
export function releaseRuntimeReservation(layout, instance) {
  if (instance?.kind !== "new") return;
  const locked = readLock(layout);
  if (locked && locked.pid === process.pid && locked.token === STARTING_TOKEN) {
    rmSync(layout.lockPath, { force: true });
  }
}

/** 往 Data Root 的宿主日志追加一行，带 ISO 时间戳；目录不存在时先建。 */
function appendLog(layout, value) {
  mkdirSync(dirname(layout.logPath), { recursive: true });
  writeFileSync(layout.logPath, `${new Date().toISOString()} ${value}\n`, {
    encoding: "utf8",
    flag: "a",
  });
}

/**
 * 启动服务并等它健康，成功返回带 `origin` 与子进程句柄的运行实例。
 *
 * 复用实例直接返回（`child: null`，不新起进程）。新实例：spawn `node <next 入口> start -H <绑定地址>
 * -p <端口>`，把 Data Root、token 与版本通过环境变量传下去，stdout/stderr 落宿主日志；
 * stderr 另留最后 4000 字符，健康超时时拼进错误信息。健康后锁从占位换成 owned 记录
 * （含 pid/token/createdAt），此后别的启动才能复用。
 *
 * 失败语义：起不来、早退、超时都会先 `stopRuntime("startup_failed")` 再抛错，不留占用中的锁；
 * 但调用方若拿到 `new` 实例后根本没调用本函数，仍需自己走 `releaseRuntimeReservation`。
 */
export async function startRuntime(
  layout,
  instance,
  { timeoutMs = START_TIMEOUT_MS, spawnImpl = spawn, fetchImpl = fetch } = {},
) {
  if (instance.kind === "reused")
    return { ...instance, origin: `http://${LOOPBACK}:${instance.port}`, child: null };
  let child;
  try {
    if (!existsSync(layout.nextBin)) throw new Error(`Runtime resource missing: ${layout.nextBin}`);
    // 绑定地址可由运维用 MUVKA_HOST 指向远端部署（与 `scripts/next-serve.mjs` 一致）；
    // 健康探测、对外 origin 与上面的端口探测都固定在回环地址，因为它们总是在同一台机器上跑。
    const bindHost = process.env.MUVKA_HOST || LOOPBACK;
    child = spawnImpl(
      layout.node,
      [layout.nextBin, "start", "-H", bindHost, "-p", String(instance.port)],
      {
        cwd: layout.webDir,
        env: {
          ...process.env,
          MUVKA_DATA_DIR: layout.dataRoot,
          MUVKA_RUNTIME_TOKEN: instance.token,
          MUVKA_RUNTIME_VERSION: VERSION,
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let spawnError;
    child.once?.("error", (error) => {
      spawnError = error;
    });
    let stderr = "";
    child.stdout?.on("data", (chunk) => appendLog(layout, String(chunk).trim()));
    child.stderr?.on("data", (chunk) => {
      // 只留尾部 4000 字符：报错信息要短，日志文件里保留全量。
      stderr = `${stderr}${String(chunk)}`.slice(-4000);
      appendLog(layout, String(chunk).trim());
    });
    // 每 250ms 探一次健康；期间子进程早退或 spawn 出错立即失败。
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null)
        throw new Error(`Runtime exited early: ${stderr || child.exitCode}`);
      if (await requestHealth(instance.port, instance.token, fetchImpl)) {
        const owned = {
          product: PRODUCT,
          version: VERSION,
          pid: child.pid,
          port: instance.port,
          token: instance.token,
          createdAt: Date.now(),
        };
        writeFileSync(layout.lockPath, JSON.stringify(owned), "utf8");
        return {
          kind: "owned",
          ...owned,
          origin: `http://${LOOPBACK}:${instance.port}`,
          child,
          logPath: layout.logPath,
          lockPath: layout.lockPath,
        };
      }
      await new Promise((resolveDone) => setTimeout(resolveDone, 250));
    }
    // 超时信息的 stderr 片段可能带 query 里的 token，先脱敏再抛。
    throw new Error(
      `Runtime health timed out; log: ${layout.logPath}; stderr: ${stderr.replaceAll(/token=[^\s]+/g, "token=[redacted]")}`,
    );
  } catch (error) {
    await stopRuntime(
      { kind: "owned", pid: child?.pid, child, lockPath: layout.lockPath },
      "startup_failed",
    );
    throw error;
  }
}

/** `ESRCH` = 目标进程已不存在，属于停止流程的正常情况，不应报错。 */
function isMissingProcessError(error) {
  return error && typeof error === "object" && "code" in error && error.code === "ESRCH";
}

/**
 * 停掉运行实例，并在确认停掉后删掉锁文件；返回传入的 `reason`（供调用方分类）。
 *
 * 复用实例直接返回：别的启动/桌面壳的服务不是本进程的服务，不能顺手杀掉。
 * Windows 用 `taskkill /T /F` 连带子进程树（`next start` 会再派生进程），其他平台发 SIGTERM；
 * 杀不掉（taskkill 非 0 且进程仍在）时抛错并**保留锁**，让下一次启动能看到真实状态。
 * `platform`/`spawnSyncImpl`/`killImpl` 可注入，测试用来验证各平台分支。
 */
export async function stopRuntime(
  instance,
  reason = "shutdown",
  { platform = process.platform, spawnSyncImpl = spawnSync, killImpl = process.kill } = {},
) {
  if (instance.kind === "reused") return;
  if (instance.pid && platform === "win32") {
    const result = spawnSyncImpl("taskkill", ["/PID", String(instance.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && processExists(instance.pid)) {
      throw new Error(`Unable to stop runtime process ${instance.pid}`);
    }
  } else if (instance.pid) {
    try {
      killImpl(instance.pid, "SIGTERM");
    } catch (error) {
      if (!isMissingProcessError(error)) throw error;
    }
  } else if (instance.child && !instance.child.killed) {
    instance.child.kill("SIGTERM");
  }
  if (instance.lockPath) rmSync(instance.lockPath, { force: true });
  return reason;
}

/**
 * CLI 入口：`start [port]` 起服务并守着，`stop` 停掉锁里记录的那个服务。
 *
 * `stop` 找不到锁直接返回；锁属主还在但证明不了身份时抛错，不杀说不清身份的进程；
 * 属主已死就删锁收尾。`start` 成功后再注册 crash/信号处理器（import 本模块不注册任何
 * 进程级处理器，测试守住这条），信号停服带 10 秒强制退出兜底，避免卡住不退。
 */
async function main() {
  const layout = resolveRuntimeLayout();
  if (process.argv[2] === "stop") {
    const locked = readLock(layout);
    if (!locked) return;
    if (!(await requestHealth(locked.port, locked.token))) {
      if (processExists(locked.pid))
        throw new Error(
          "Runtime lock belongs to a live process that does not prove product identity",
        );
      rmSync(layout.lockPath, { force: true });
      return;
    }
    await stopRuntime({ kind: "owned", ...locked, lockPath: layout.lockPath }, "host_stop");
    return;
  }
  if (process.argv[2] !== "start")
    throw new Error("Usage: node scripts/runtime-host.mjs <start [port]|stop>");
  const instance = await acquireRuntimeInstance(layout, {
    port: Number(process.argv[3] || DEFAULT_PORT),
  });
  const runtime = await startRuntime(layout, instance);
  console.log(`Runtime ready at http://${LOOPBACK}:${runtime.port}`);
  const crash = (error) => {
    console.error("[runtime-host] uncaught exception:", error);
    stopRuntime({ ...runtime, lockPath: layout.lockPath }, "crash").finally(() => process.exit(1));
  };
  const stop = () => {
    const forceExitTimer = setTimeout(() => process.exit(1), 10000);
    forceExitTimer.unref();
    stopRuntime({ ...runtime, lockPath: layout.lockPath }, "signal")
      .finally(() => process.exit())
      .finally(() => clearTimeout(forceExitTimer));
  };
  process.once("uncaughtException", crash);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(`Runtime startup failed: ${error.message}`);
    process.exitCode = 1;
  });
