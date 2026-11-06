/**
 * 有效出站配置：把持久化设置、代理密码与系统代理探测折叠成一份 `EffectiveOutboundConfig`，挂在
 * `globalThis.__muvkaOutboundNetwork` 上。
 *
 * 为什么挂 globalThis：路由包与后台 worker 必须看到同一份配置与同一批 dispatcher（与 `context.ts` 的进程级
 * 单例同一口径）。数据通道：`settings` 表行 `outbound_network`（写入口只有 `systemConfigCommands.ts` 的
 * `saveOutboundNetworkSettings`）→ 本模块读行、读密钥文件 → `currentOutboundConfig()` 每次返回一份快照，
 * 由 `outboundPolicy.ts` 在每次出站调用开头取一次，整条重定向链用同一份。
 * 不变量（fail-closed，INV-2）：行损坏、密码引用丢失、系统代理读不到或不受支持时，配置是 `unavailable`，
 * 需要代理的请求由调用方抛错，不静默改直连；发布前或进程状态缺失时同样按 `unavailable` 处理——
 * 唯独 `VITEST` 下未发布视为直连（与 `secrets.ts` 的测试替身同口径），让不建库的纯单测可跑。
 * 密码明文只存在本模块的内存状态与密钥文件，不进日志、不进错误信息、不进视图。
 * dispatcher 生命周期：{@link cachedDispatcher} 按端点身份缓存，设置 revision 变化时对旧的代理 dispatcher
 * 调用 `close()`（优雅关闭，在途流式响应跑完再关），不 `destroy()`；创建动作由调用方传入，本模块不依赖传输库。
 */
import type { MuvkaDb } from "@muvka/db";
import {
  OUTBOUND_NETWORK_SETTING_KEY,
  type OutboundNetworkStored,
  OutboundNetworkStoredSchema,
  type OutboundNetworkView,
} from "@muvka/shared";
import {
  type BypassRule,
  type EffectiveOutboundConfig,
  type ProxyEndpoint,
  parseBypassRule,
} from "./outboundRoute";
import { MASKED_VALUE, readNetworkSecret } from "./secrets";
import { type SystemProxyRead, type SystemProxySnapshot, readSystemProxy } from "./systemProxy";

/** 系统代理快照的存活时间：过期后先用旧值、后台刷新，单位毫秒。 */
const SYSTEM_PROXY_TTL_MS = 60_000;

/** 持久化设置的读取结果：没有行、行不可用，或有效设置。 */
export type StoredOutboundNetwork = OutboundNetworkStored | "absent" | "invalid";

/** 系统探测的输入：未探测、读不到，或一次成功的读取。 */
export type SystemProxyInput = SystemProxyRead | "unreadable" | null;

/** 可关闭的 dispatcher 句柄（传输库的 Agent / ProxyAgent 都满足）。 */
type ClosableDispatcher = { close(): Promise<void> | void };

/** 可注入的依赖，供单测替换系统探测与时钟。 */
type PublishDeps = {
  readSystem?: () => Promise<SystemProxyRead>;
  now?: () => number;
};

type SystemState = {
  read: SystemProxyRead | null;
  failed: boolean;
  checkedAt: number;
  inflight: Promise<void> | null;
};

type OutboundState = {
  stored: StoredOutboundNetwork;
  password: string | null;
  system: SystemState;
  readSystem: () => Promise<SystemProxyRead>;
  now: () => number;
};

type GlobalSlot = {
  state?: OutboundState;
  dispatchers: Map<string, ClosableDispatcher>;
};

const globalRef = globalThis as unknown as { __muvkaOutboundNetwork?: GlobalSlot };

/** 取进程级槽位；dispatcher 缓存独立于设置状态，重新发布时保留。 */
function slot(): GlobalSlot {
  globalRef.__muvkaOutboundNetwork ??= { dispatchers: new Map() };
  return globalRef.__muvkaOutboundNetwork;
}

// ── 读取持久化设置 ───────────────────────────────────────────────────────────

/**
 * 读 `settings.outbound_network`：没有行 = `absent`；JSON 损坏、形状或版本不认识 = `invalid`。
 * 只读，不修复；管理员保存即覆盖。
 */
export function readOutboundNetworkStored(db: MuvkaDb): StoredOutboundNetwork {
  const row = db.$client
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(OUTBOUND_NETWORK_SETTING_KEY) as { value: string } | undefined;
  if (!row) return "absent";
  try {
    const parsed = OutboundNetworkStoredSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : "invalid";
  } catch {
    return "invalid";
  }
}

/** 读代理密码；引用为空、引用丢失或密钥文件读不动都按「没有密码」处理（由调用方 fail-closed）。 */
function readStoredPassword(stored: StoredOutboundNetwork): string | null {
  if (typeof stored === "string" || !stored.custom?.passwordRef) return null;
  try {
    return readNetworkSecret(stored.custom.passwordRef);
  } catch {
    return null;
  }
}

/** 给客户端的视图：密码永不回显，只回掩码与「是否已设置」；行损坏时回默认值并标 `configError`。 */
export function toOutboundNetworkView(
  stored: StoredOutboundNetwork,
  passwordSet?: boolean,
): OutboundNetworkView {
  if (stored === "absent" || stored === "invalid") {
    return {
      mode: "direct",
      custom: null,
      bypass: [],
      remoteMedia: "proxy",
      revision: 0,
      ...(stored === "invalid" ? { configError: "outbound_network_config_invalid" as const } : {}),
    };
  }
  const set = passwordSet ?? readStoredPassword(stored) !== null;
  return {
    mode: stored.mode,
    custom: stored.custom
      ? {
          scheme: stored.custom.scheme,
          host: stored.custom.host,
          port: stored.custom.port,
          username: stored.custom.username,
          passwordSet: set,
          password: set ? MASKED_VALUE : "",
        }
      : null,
    bypass: stored.bypass,
    remoteMedia: stored.remoteMedia,
    revision: stored.revision,
  };
}

// ── 纯函数：折叠成有效配置 ───────────────────────────────────────────────────

/** 把已校验的直连规则文本解析成规则对象；解析不了的丢弃（保存时已按同一语法校验）。 */
function parseRules(texts: readonly string[], source: "user" | "system"): BypassRule[] {
  return texts.flatMap((text) => {
    const rule = parseBypassRule(text, source);
    return rule ? [rule] : [];
  });
}

/** 系统快照里的一个端点；凭证只来自环境变量，操作系统设置里没有。 */
function systemEndpoint(
  hostPort: SystemProxySnapshot["http"],
  credentials: SystemProxyRead["credentials"]["http"],
  source: SystemProxySnapshot["source"],
): ProxyEndpoint | null {
  if (!hostPort) return null;
  return {
    scheme: "http",
    host: hostPort.host,
    port: hostPort.port,
    auth: credentials ? { ...credentials } : null,
    source: source === "environment" ? "system_env" : "system_os",
  };
}

/**
 * 折叠成有效配置（单测主体，不读任何外部状态）。
 *
 * 自定义模式：同一个端点同时用于 http 与 https 目标；用户名非空而没有保存密码引用时按空密码认证
 * （有些代理只认用户名），引用存在但密钥丢失才是 `proxy_credentials_missing`。
 * 系统模式：读不到 → `system_proxy_unreadable`；只有自动配置脚本 / 自动发现 / SOCKS →
 * `system_proxy_unsupported`；什么都没有 → 直连（`system_none`）；用户直连规则与系统规则合并。
 */
export function buildEffectiveConfig(input: {
  stored: StoredOutboundNetwork;
  password: string | null;
  system: SystemProxyInput;
}): EffectiveOutboundConfig {
  const { stored, password, system } = input;
  if (stored === "absent") return { kind: "direct", revision: 0, reason: "mode_direct" };
  if (stored === "invalid") {
    return { kind: "unavailable", revision: 0, code: "outbound_network_config_invalid" };
  }
  const { revision } = stored;
  if (stored.mode === "direct") return { kind: "direct", revision, reason: "mode_direct" };

  if (stored.mode === "custom") {
    const custom = stored.custom;
    if (!custom) {
      return { kind: "unavailable", revision, code: "outbound_network_config_invalid" };
    }
    if (custom.passwordRef !== null && password === null) {
      return { kind: "unavailable", revision, code: "proxy_credentials_missing" };
    }
    const endpoint = (): ProxyEndpoint => ({
      scheme: custom.scheme,
      host: custom.host,
      port: custom.port,
      auth: custom.username ? { username: custom.username, password: password ?? "" } : null,
      source: "custom",
    });
    return {
      kind: "proxy",
      revision,
      http: endpoint(),
      https: endpoint(),
      bypass: parseRules(stored.bypass, "user"),
      remoteMedia: stored.remoteMedia,
    };
  }

  if (system === null || system === "unreadable") {
    return { kind: "unavailable", revision, code: "system_proxy_unreadable" };
  }
  const { snapshot, credentials } = system;
  if (!snapshot.http && !snapshot.https) {
    return snapshot.unsupported.length > 0
      ? { kind: "unavailable", revision, code: "system_proxy_unsupported" }
      : { kind: "direct", revision, reason: "system_none" };
  }
  return {
    kind: "proxy",
    revision,
    http: systemEndpoint(snapshot.http, credentials.http, snapshot.source),
    https: systemEndpoint(snapshot.https, credentials.https, snapshot.source),
    bypass: [...parseRules(snapshot.bypass, "system"), ...parseRules(stored.bypass, "user")],
    remoteMedia: stored.remoteMedia,
  };
}

// ── 进程级状态 ───────────────────────────────────────────────────────────────

/** 刷新系统代理快照；同一时刻只跑一次。失败时沿用上次成功的快照并标 `stale`，从未成功则标记失败。 */
function refreshSystem(state: OutboundState): Promise<void> {
  const system = state.system;
  if (system.inflight) return system.inflight;
  system.checkedAt = state.now();
  system.inflight = state
    .readSystem()
    .then((read) => {
      system.read = read;
      system.failed = false;
    })
    .catch(() => {
      if (system.read) {
        system.read = { ...system.read, snapshot: { ...system.read.snapshot, stale: true } };
      } else {
        system.failed = true;
      }
    })
    .finally(() => {
      system.inflight = null;
    });
  return system.inflight;
}

/**
 * 发布出站网络状态：启动时与保存设置后调用。
 *
 * 同步读设置行与密码；系统模式同时启动一次异步探测。revision 变化时优雅关闭旧的代理 dispatcher。
 * `deps` 只给单测注入系统探测与时钟。
 */
export function publishOutboundNetworkState(db: MuvkaDb, deps: PublishDeps = {}): void {
  const target = slot();
  const stored = readOutboundNetworkStored(db);
  const previous = target.state;
  const next: OutboundState = {
    stored,
    password: readStoredPassword(stored),
    system: { read: null, failed: false, checkedAt: 0, inflight: null },
    readSystem: deps.readSystem ?? (() => readSystemProxy()),
    now: deps.now ?? Date.now,
  };
  const revisionOf = (value: StoredOutboundNetwork | undefined) =>
    value === undefined ? undefined : typeof value === "string" ? 0 : value.revision;
  const changed = previous !== undefined && revisionOf(previous.stored) !== revisionOf(stored);
  // 同 revision 重新发布（例如启动步骤重复执行）沿用已有的系统探测结果，不重复起子进程。
  if (previous && !changed && typeof stored !== "string" && stored.mode === "system") {
    next.system = previous.system;
    next.readSystem = previous.readSystem;
  }
  target.state = next;
  if (changed) closeProxyDispatchers(target);
  if (typeof stored !== "string" && stored.mode === "system" && !next.system.read) {
    void refreshSystem(next);
  }
}

/** 优雅关闭缓存里全部代理 dispatcher；共享的直连 dispatcher 与设置无关，保留。 */
function closeProxyDispatchers(target: GlobalSlot): void {
  for (const [key, dispatcher] of target.dispatchers) {
    if (!key.startsWith("proxy:")) continue;
    target.dispatchers.delete(key);
    try {
      void Promise.resolve(dispatcher.close()).catch(() => {});
    } catch {
      // 关闭失败不影响新配置生效。
    }
  }
}

/**
 * 按身份缓存 dispatcher：同一 `identity`（端点身份 + 凭证指纹，由调用方拼）返回同一实例。
 * 代理类的身份必须以 `proxy:` 开头，设置 revision 变化时才会被关闭。
 */
export function cachedDispatcher<T extends ClosableDispatcher>(
  identity: string,
  create: () => T,
): T {
  const cache = slot().dispatchers;
  const existing = cache.get(identity);
  if (existing) return existing as T;
  const created = create();
  cache.set(identity, created);
  return created;
}

/**
 * 当前有效配置的一份快照。
 *
 * 系统模式在首次探测完成前等待它，之后 TTL 过期则「先用旧值、后台刷新」。状态缺失：生产路径上
 * `serverContext()` 总先于任何出站调用，不会发生；发生时按 `unavailable` fail-closed，`VITEST` 下视为直连。
 */
export async function currentOutboundConfig(): Promise<EffectiveOutboundConfig> {
  const state = slot().state;
  if (!state) {
    return process.env.VITEST
      ? { kind: "direct", revision: 0, reason: "mode_direct" }
      : { kind: "unavailable", revision: 0, code: "outbound_network_config_invalid" };
  }
  const { stored, system } = state;
  if (typeof stored !== "string" && stored.mode === "system") {
    if (!system.read && !system.failed) await refreshSystem(state);
    else if (state.now() - system.checkedAt > SYSTEM_PROXY_TTL_MS) void refreshSystem(state);
  }
  return buildEffectiveConfig({
    stored,
    password: state.password,
    system: system.read ?? (system.failed ? "unreadable" : null),
  });
}

/**
 * 强制重新读取系统代理（连接测试与设置页读取用），返回最新快照；从未读成功返回 `"unreadable"`。
 * 未发布状态或非系统模式时仍会读一次，让设置页能提示「系统代理当前是什么」。
 */
export async function forceRefreshSystemProxy(): Promise<SystemProxySnapshot | "unreadable"> {
  const state = slot().state;
  if (!state) return "unreadable";
  await refreshSystem(state);
  return state.system.read?.snapshot ?? "unreadable";
}

/** 单测用：清掉进程级状态与 dispatcher 缓存（不关闭任何东西）。 */
export function resetOutboundNetworkStateForTests(): void {
  globalRef.__muvkaOutboundNetwork = undefined;
}
