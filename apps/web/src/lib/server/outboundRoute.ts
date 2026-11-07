/**
 * 出站线路判定与系统代理文本解析：全部是纯函数，不读系统设置、不读环境、不触网、不写日志。
 *
 * 分工：`outboundPolicy.ts` 先判定一个请求**能不能**发（放行范围），本模块只在已放行的请求之间选
 * 直连、固定地址直连或走代理——它没有任何能把放行判定的拒绝变成放行的入口，直连规则也只改线路。
 * 系统代理的读取（注册表、`scutil`、环境变量的实际采集）在设置模块里，那里把文本交给这里解析，
 * 因此解析函数只接收字符串或对象，凭证与快照分开返回（快照里只有 `hasAuth`）。
 */

import { isIP } from "node:net";
import { isValidBypassRule } from "@muvka/shared";
import { type OutboundPurpose, isPublicAddress } from "./outboundPolicy";

type LookupAddress = { address: string; family: number };

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 到代理这一跳的端点；`auth` 只存在于服务端内存。 */
export type ProxyEndpoint = {
  scheme: "http" | "https";
  host: string;
  port: number;
  auth: { username: string; password: string } | null;
  source: "custom" | "system_os" | "system_env";
};

/** 有效配置不可用的原因；不可用时需要走代理的请求一律失败，不静默改直连。 */
export type EffectiveUnavailableCode =
  | "system_proxy_unsupported"
  | "system_proxy_unreadable"
  | "proxy_credentials_missing"
  | "outbound_network_config_invalid";

/** 一条已解析的直连规则；`source` 区分用户填的与系统读到的（只影响判定结果里的 `reason`）。 */
export type BypassRule = { source: "user" | "system" } & (
  | { kind: "exact"; host: string }
  | { kind: "suffix"; host: string }
  | { kind: "cidr"; family: 4 | 6; network: bigint; prefix: number }
  | { kind: "local" }
  | { kind: "all" }
);

export type EffectiveOutboundConfig =
  | { kind: "direct"; revision: number; reason: "mode_direct" | "system_none" }
  | {
      kind: "proxy";
      revision: number;
      /** 目标为 `http://` 时用。 */
      http: ProxyEndpoint | null;
      /** 目标为 `https://` 时用。 */
      https: ProxyEndpoint | null;
      bypass: BypassRule[];
      remoteMedia: "proxy" | "direct_pinned";
    }
  | { kind: "unavailable"; revision: number; code: EffectiveUnavailableCode };

export type DirectReason =
  | "mode_direct"
  | "builtin_local"
  | "resolved_private"
  | "user_bypass"
  | "system_bypass"
  | "no_proxy_for_scheme"
  | "remote_media_direct";

export type OutboundRoute =
  | { kind: "direct"; pinned: boolean; reason: DirectReason }
  | { kind: "proxy"; endpoint: ProxyEndpoint }
  | { kind: "blocked"; code: EffectiveUnavailableCode };

// ── 地址与直连规则 ───────────────────────────────────────────────────────────

/** 去掉 IPv6 字面量的方括号与域名末尾的根点，统一小写。 */
function normalizeHost(hostname: string): string {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return bare.toLowerCase().replace(/\.$/, "");
}

/** IP 字面量转 128 位以内整数；不是合法 IP 返回 null。IPv6 支持 `::` 缩写与内嵌 IPv4 尾巴。 */
function ipToBigInt(address: string): { family: 4 | 6; value: bigint } | null {
  const family = isIP(address);
  if (family === 4) {
    const value = address.split(".").reduce((acc, part) => (acc << 8n) + BigInt(part), 0n);
    return { family: 4, value };
  }
  if (family !== 6) return null;
  let text = address.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (tail) {
    const v4 = ipToBigInt(tail);
    if (!v4) return null;
    const high = (v4.value >> 16n).toString(16);
    const low = (v4.value & 0xffffn).toString(16);
    text = `${text.slice(0, -tail.length)}${high}:${low}`;
  }
  const [head = "", rest, extra] = text.split("::");
  if (extra !== undefined) return null;
  const left = head === "" ? [] : head.split(":");
  const right = rest === undefined || rest === "" ? [] : rest.split(":");
  const missing = 8 - left.length - right.length;
  if (rest === undefined ? left.length !== 8 : missing < 1) return null;
  const groups = rest === undefined ? left : [...left, ...Array(missing).fill("0"), ...right];
  return {
    family: 6,
    value: groups.reduce((acc, group) => (acc << 16n) + BigInt(`0x${group}`), 0n),
  };
}

/**
 * 解析一条直连规则；语法与共享的 `isValidBypassRule` 一致（它同时是用户输入的校验口径）。
 * 系统来源额外接受 `*`（环境变量 `no_proxy=*`，全部直连），用户输入不接受。
 */
export function parseBypassRule(
  text: string,
  source: "user" | "system" = "user",
): BypassRule | null {
  const rule = text.trim().toLowerCase();
  if (rule === "*" && source === "system") return { source, kind: "all" };
  if (!isValidBypassRule(rule)) return null;
  if (rule === "<local>") return { source, kind: "local" };
  const slash = rule.indexOf("/");
  if (slash >= 0) {
    const ip = ipToBigInt(rule.slice(0, slash));
    const prefix = Number(rule.slice(slash + 1));
    if (!ip) return null;
    const bits = ip.family === 4 ? 32 : 128;
    if (prefix > bits) return null;
    const hostBits = BigInt(bits - prefix);
    return {
      source,
      kind: "cidr",
      family: ip.family,
      network: (ip.value >> hostBits) << hostBits,
      prefix,
    };
  }
  const ip = ipToBigInt(rule);
  if (ip) {
    return {
      source,
      kind: "cidr",
      family: ip.family,
      network: ip.value,
      prefix: ip.family === 4 ? 32 : 128,
    };
  }
  if (rule.startsWith("*.")) return { source, kind: "suffix", host: rule.slice(2) };
  if (rule.startsWith(".")) return { source, kind: "suffix", host: rule.slice(1) };
  return { source, kind: "exact", host: rule };
}

function ruleMatches(host: string, rule: BypassRule): boolean {
  const ip = ipToBigInt(host);
  switch (rule.kind) {
    case "all":
      return true;
    case "local":
      return !ip && !host.includes(".");
    case "exact":
      return !ip && host === rule.host;
    case "suffix":
      return !ip && (host === rule.host || host.endsWith(`.${rule.host}`));
    case "cidr": {
      if (!ip || ip.family !== rule.family) return false;
      const hostBits = BigInt((rule.family === 4 ? 32 : 128) - rule.prefix);
      return ip.value >> hostBits === rule.network >> hostBits;
    }
  }
}

/** 返回第一条命中的直连规则；`decideOutboundRoute` 用它区分用户来源与系统来源。 */
export function findBypass(hostname: string, rules: readonly BypassRule[]): BypassRule | undefined {
  const host = normalizeHost(hostname);
  return rules.find((rule) => ruleMatches(host, rule));
}

/** 主机名（或 IP 字面量，可带方括号）是否命中任一直连规则。 */
export function matchesBypass(hostname: string, rules: readonly BypassRule[]): boolean {
  return findBypass(hostname, rules) !== undefined;
}

// ── 线路判定 ─────────────────────────────────────────────────────────────────

/**
 * 在已放行的请求之间选线路。规则按顺序、先中先停：
 * R0 直连模式；R1～R3 内置直连（`localhost`、非公网 IP 字面量、单标签主机——把本机或局域网地址交给代理，
 * 代理会在它自己那台机器上解析与连接，既是语义错误也是越界）；配置不可用时其余一律 `blocked`；
 * R4 用户 / 系统直连列表；R5 远程素材按 `remoteMedia` 开关直连并固定地址；
 * R6 provider / 白名单 origin 的本机解析结果全部非公网则直连；R7 按目标协议取代理端点。
 * `pinned` 表示直连时连接放行阶段验证过的地址，只对远程素材有意义。
 */
export function decideOutboundRoute(input: {
  url: URL;
  purpose: OutboundPurpose;
  /** 放行判定的结果；被拒的请求根本走不到这里。 */
  target: { pinnedAddress?: LookupAddress };
  allowedPrivateOrigin: boolean;
  config: EffectiveOutboundConfig;
  /** provider / 白名单 origin 在代理模式下的本机解析结果；超时或失败为 `"unresolved"`。 */
  resolved: LookupAddress[] | "unresolved" | "not_needed";
}): OutboundRoute {
  const { url, purpose, config } = input;
  const pinned = purpose === "remote_media" && input.target.pinnedAddress !== undefined;
  const direct = (reason: DirectReason, withPin = pinned): OutboundRoute => ({
    kind: "direct",
    pinned: withPin,
    reason,
  });
  if (config.kind === "direct") return direct("mode_direct");

  const host = normalizeHost(url.hostname);
  const literal = isIP(host) !== 0;
  if (host === "localhost" || host.endsWith(".localhost")) return direct("builtin_local");
  if (literal && !isPublicAddress(host)) return direct("builtin_local");
  if (!literal && !host.includes(".")) return direct("builtin_local");

  if (config.kind === "unavailable") return { kind: "blocked", code: config.code };

  const bypass = findBypass(host, config.bypass);
  if (bypass) return direct(bypass.source === "user" ? "user_bypass" : "system_bypass");

  const treatedLikeProvider = purpose === "provider" || input.allowedPrivateOrigin;
  if (!treatedLikeProvider && config.remoteMedia === "direct_pinned") {
    return direct("remote_media_direct");
  }
  if (
    treatedLikeProvider &&
    Array.isArray(input.resolved) &&
    input.resolved.length > 0 &&
    input.resolved.every(({ address }) => !isPublicAddress(address))
  ) {
    return direct("resolved_private", false);
  }
  const endpoint = url.protocol === "https:" ? config.https : config.http;
  if (!endpoint) return direct("no_proxy_for_scheme", false);
  // 经代理的跳由代理按主机名自行解析，本机无法把连接固定到已验证的 IP——这是 INV-2 的明文例外
  // （2026-11-06 出站跨源重定向收敛，设计 D-1504）。本机预检仍先于选路执行且与代理配置无关：
  // 解析到非公网地址的目标在 `resolveSafeOutboundTarget` 与上面 `resolved_private` 分支就已被拒绝，
  // 走不到这里；代理侧解析与本机预检的分歧是已声明的残余风险，不得在文档或界面里宣称代理模式下仍有完整固定。
  return { kind: "proxy", endpoint };
}

// ── 系统代理文本解析 ─────────────────────────────────────────────────────────

/** 系统代理里本模块不支持的形态；出现时需要走代理的请求会失败，而不是悄悄直连。 */
export type UnsupportedSystemProxy = "auto_config_script" | "auto_detect" | "socks";

/** 快照里的代理端点：只有「是否带凭证」，没有凭证本身。 */
export type SystemProxyHostPort = { host: string; port: number; hasAuth: boolean };

export interface ParsedSystemProxy {
  http: SystemProxyHostPort | null;
  https: SystemProxyHostPort | null;
  bypass: string[];
  ignoredBypass: number;
  unsupported: UnsupportedSystemProxy[];
}

/** 解析 `host:port`、`[v6]:port`，允许前缀 `scheme://` 与 `user:pass@`；端口缺失或越界返回 null。 */
function parseHostPort(text: string): SystemProxyHostPort | null {
  const body = text
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "");
  const at = body.lastIndexOf("@");
  const hasAuth = at >= 0;
  const hostPort = hasAuth ? body.slice(at + 1) : body;
  const match = /^(\[[^\]]+\]|[^:\s]+):(\d{1,5})$/.exec(hostPort);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  const host = (match[1] ?? "").replace(/^\[|\]$/g, "");
  return host ? { host, port, hasAuth } : null;
}

/** `a.b.*` 这类八位组对齐的通配转 CIDR（`10.*` → `10.0.0.0/8`）；不是这种形态返回 null。 */
function octetWildcardToCidr(text: string): string | null {
  const match = /^(\d{1,3}(?:\.\d{1,3}){0,2})\.\*$/.exec(text);
  if (!match) return null;
  const octets = (match[1] ?? "").split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  const padded = [...octets, ...Array(4 - octets.length).fill(0)];
  return `${padded.join(".")}/${octets.length * 8}`;
}

/** 把一条系统给出的例外归一成规则文本；写不成合法规则返回 null（由调用方计入忽略数）。 */
function normalizeSystemBypass(entry: string): string | null {
  const text = entry.trim();
  if (!text) return null;
  if (text.toLowerCase() === "<local>") return "<local>";
  const wildcard = octetWildcardToCidr(text);
  if (wildcard) return wildcard;
  // macOS 的短写 CIDR：`169.254/16`、`10/8`
  const short = /^(\d{1,3}(?:\.\d{1,3}){0,2})\/(\d{1,2})$/.exec(text);
  const candidate = short
    ? `${[...(short[1] ?? "").split("."), ...Array(4 - (short[1] ?? "").split(".").length).fill("0")].join(".")}/${short[2]}`
    : text;
  return parseBypassRule(candidate, "system") ? candidate : null;
}

/** 解析 `reg query` 的输出：`    Name    REG_TYPE    Value` 一行一个值。 */
export function parseRegQueryOutput(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_\w+\s+(.*?)\s*$/.exec(line);
    if (match?.[1]) values[match[1]] = match[2] ?? "";
  }
  return values;
}

/**
 * 解析注册表 `ProxyServer`：`host:port`（全部协议共用）或 `http=h:p;https=h:p;socks=h:p`（按协议拆）。
 * `socks=` 与 `socks5://` 记入不支持项，其余协议（ftp 等）忽略。
 */
export function parseRegistryProxyServer(value: string): {
  http: SystemProxyHostPort | null;
  https: SystemProxyHostPort | null;
  unsupported: UnsupportedSystemProxy[];
} {
  const text = value.trim();
  const unsupported: UnsupportedSystemProxy[] = [];
  const empty = { http: null, https: null, unsupported };
  if (!text) return empty;
  if (!text.includes("=")) {
    if (/^socks/i.test(text)) return { ...empty, unsupported: ["socks"] };
    const single = parseHostPort(text);
    return { http: single, https: single ? { ...single } : null, unsupported };
  }
  let http: SystemProxyHostPort | null = null;
  let https: SystemProxyHostPort | null = null;
  for (const entry of text.split(";")) {
    const eq = entry.indexOf("=");
    if (eq < 0) continue;
    const protocol = entry.slice(0, eq).trim().toLowerCase();
    const endpoint = parseHostPort(entry.slice(eq + 1));
    if (protocol === "http") http = endpoint;
    else if (protocol === "https") https = endpoint;
    else if (protocol.startsWith("socks") && !unsupported.includes("socks"))
      unsupported.push("socks");
  }
  return { http, https, unsupported };
}

/** 解析注册表 `ProxyOverride`（分号分隔）：`<local>`、`*.corp`、`10.*` 转成直连规则文本，不认识的计数丢弃。 */
export function parseRegistryProxyOverride(value: string): {
  bypass: string[];
  ignoredBypass: number;
} {
  const bypass: string[] = [];
  let ignoredBypass = 0;
  for (const entry of value.split(";")) {
    if (!entry.trim()) continue;
    const normalized = normalizeSystemBypass(entry);
    if (normalized && normalized !== "*") bypass.push(normalized);
    else ignoredBypass += 1;
  }
  return { bypass, ignoredBypass };
}

/**
 * 解析 `scutil --proxy` 的输出：HTTP / HTTPS 端点、`ExceptionsList`（短写 CIDR 补全）、
 * `ExcludeSimpleHostnames`（等价 `<local>`）；自动配置脚本、自动发现、SOCKS 记入不支持项。
 */
export function parseScutilProxy(output: string): ParsedSystemProxy {
  const values = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of output.split(/\r?\n/)) {
    if (inExceptions) {
      const item = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line);
      if (item?.[1]) {
        exceptions.push(item[1]);
        continue;
      }
      inExceptions = false;
    }
    const pair = /^\s*(\w+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!pair?.[1]) continue;
    if (pair[1] === "ExceptionsList") {
      inExceptions = true;
      continue;
    }
    if (!values.has(pair[1])) values.set(pair[1], pair[2] ?? "");
  }
  const endpoint = (prefix: "HTTP" | "HTTPS"): SystemProxyHostPort | null => {
    if (values.get(`${prefix}Enable`) !== "1") return null;
    const host = values.get(`${prefix}Proxy`);
    const port = Number(values.get(`${prefix}Port`));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, hasAuth: false };
  };
  const bypass: string[] = [];
  let ignoredBypass = 0;
  for (const entry of exceptions) {
    const normalized = normalizeSystemBypass(entry);
    if (normalized) bypass.push(normalized);
    else ignoredBypass += 1;
  }
  if (values.get("ExcludeSimpleHostnames") === "1") bypass.push("<local>");
  const unsupported: UnsupportedSystemProxy[] = [];
  if (values.get("ProxyAutoConfigEnable") === "1") unsupported.push("auto_config_script");
  if (values.get("ProxyAutoDiscoveryEnable") === "1") unsupported.push("auto_detect");
  if (values.get("SOCKSEnable") === "1") unsupported.push("socks");
  return { http: endpoint("HTTP"), https: endpoint("HTTPS"), bypass, ignoredBypass, unsupported };
}

/** 环境变量里解出的凭证；只给设置模块建代理端点用，永远不进快照、不写日志。 */
export type ProxyCredentials = { username: string; password: string } | null;

function decodeUserinfoPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * 解析服务端进程的环境变量代理：`https_proxy` / `http_proxy` / `no_proxy`，小写优先于大写；
 * 值里的 `user:pass@` 解码后放进 `credentials`，快照部分只有 `hasAuth`。`ALL_PROXY` 与非 http(s)
 * 方案不支持：socks 方案记入不支持项，其余忽略。`no_proxy=*` 解为规则 `*`（全部直连）。
 */
export function parseEnvProxy(
  env: Readonly<Record<string, string | undefined>>,
): ParsedSystemProxy & {
  credentials: { http: ProxyCredentials; https: ProxyCredentials };
} {
  const pick = (lower: string, upper: string) =>
    env[lower]?.trim() || env[upper]?.trim() || undefined;
  const unsupported: UnsupportedSystemProxy[] = [];
  const markSocks = () => {
    if (!unsupported.includes("socks")) unsupported.push("socks");
  };
  const parseOne = (
    raw: string | undefined,
  ): { endpoint: SystemProxyHostPort | null; credentials: ProxyCredentials } => {
    const none = { endpoint: null, credentials: null };
    if (!raw) return none;
    const match =
      /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:([^@/]*)@)?(\[[^\]]+\]|[^/:\s]+)(?::(\d{1,5}))?\/?$/i.exec(
        raw,
      );
    if (!match) return none;
    const scheme = (match[1] ?? "http").toLowerCase();
    if (scheme.startsWith("socks")) {
      markSocks();
      return none;
    }
    if (scheme !== "http" && scheme !== "https") return none;
    const port = match[4] ? Number(match[4]) : scheme === "https" ? 443 : 80;
    if (port < 1 || port > 65535) return none;
    const userinfo = match[2];
    let credentials: ProxyCredentials = null;
    if (userinfo) {
      const colon = userinfo.indexOf(":");
      credentials = {
        username: decodeUserinfoPart(colon < 0 ? userinfo : userinfo.slice(0, colon)),
        password: colon < 0 ? "" : decodeUserinfoPart(userinfo.slice(colon + 1)),
      };
    }
    return {
      endpoint: {
        host: (match[3] ?? "").replace(/^\[|\]$/g, ""),
        port,
        hasAuth: userinfo !== undefined,
      },
      credentials,
    };
  };
  const https = parseOne(pick("https_proxy", "HTTPS_PROXY"));
  const http = parseOne(pick("http_proxy", "HTTP_PROXY"));
  const all = pick("all_proxy", "ALL_PROXY");
  if (all && /^socks/i.test(all)) markSocks();

  const bypass: string[] = [];
  let ignoredBypass = 0;
  for (const entry of (pick("no_proxy", "NO_PROXY") ?? "").split(",")) {
    const text = entry.trim();
    if (!text) continue;
    if (parseBypassRule(text, "system")) bypass.push(text);
    else ignoredBypass += 1;
  }
  return {
    http: http.endpoint,
    https: https.endpoint,
    bypass,
    ignoredBypass,
    unsupported,
    credentials: { http: http.credentials, https: https.credentials },
  };
}
