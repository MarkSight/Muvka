/**
 * 系统代理的读取：只读采集「运行 Muvka 服务端进程的那台设备、那个进程身份」的代理设置。
 *
 * 数据通道：`outboundNetworkSettings.ts` 在系统模式下调用 {@link readSystemProxy}，拿到快照与环境变量凭证，
 * 文本解析全部交给 `outboundRoute.ts` 的纯函数。本模块只负责「执行只读命令 / 取环境变量」并拼装结果。
 * 读取顺序（D-903）：win32 读当前用户的 Internet 代理设置（注册表），darwin 读 `scutil --proxy`；
 * 手动代理未启用或其他平台时读进程环境变量；都没有时，看到自动配置脚本 / 自动发现 / 仅 SOCKS 标
 * `unsupported`，否则 `none`（等价直连）。
 * 不变量：子进程只读不写、`windowsHide`、默认 3 秒超时；失败统一抛 `system_proxy_unreadable`，错误信息不带
 * 命令输出（输出里可能有代理地址）；环境变量里的凭证只在返回值的 `credentials`，不进快照、不写日志。
 */
import { execFile } from "node:child_process";
import {
  type ParsedSystemProxy,
  type ProxyCredentials,
  type SystemProxyHostPort,
  type UnsupportedSystemProxy,
  parseEnvProxy,
  parseRegQueryOutput,
  parseRegistryProxyOverride,
  parseRegistryProxyServer,
  parseScutilProxy,
} from "./outboundRoute";

/** Windows 当前用户的系统 Internet 代理设置键（标准位置）。 */
export const INTERNET_SETTINGS_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

/** 子进程读取的默认超时，单位毫秒。 */
const COMMAND_TIMEOUT_MS = 3000;

/** 系统代理快照；对外视图里只有 `hasAuth`，没有任何凭证。 */
export type SystemProxySnapshot = {
  platform: "win32" | "darwin" | "other";
  source: "os" | "environment" | "none";
  http: SystemProxyHostPort | null;
  https: SystemProxyHostPort | null;
  /** 归一化后的直连规则文本。 */
  bypass: string[];
  ignoredBypass: number;
  unsupported: UnsupportedSystemProxy[];
  readAt: number;
  /** 本次刷新失败、沿用上次成功快照时为 true。 */
  stale?: true;
};

/** 一次读取的结果：快照加上只在服务端内存里使用的环境变量凭证。 */
export type SystemProxyRead = {
  snapshot: SystemProxySnapshot;
  credentials: { http: ProxyCredentials; https: ProxyCredentials };
};

/** 执行只读命令并返回 stdout；失败（含非 0 退出码）抛错。可注入，测试不起子进程。 */
export type RunCommand = (file: string, args: readonly string[]) => Promise<string>;

/** 默认的命令执行：`execFile`，不经 shell，隐藏窗口。 */
const defaultRunCommand: RunCommand = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { windowsHide: true, timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

/** 在 `timeoutMs` 内等命令结果；超时或失败都折成 `system_proxy_unreadable`（不带原始输出）。 */
async function runWithTimeout(
  runCommand: RunCommand,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runCommand(file, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
  } catch {
    throw new Error("system_proxy_unreadable");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 系统设置解析出的原始结果，尚未与环境变量合并。 */
type OsRead = ParsedSystemProxy;

/** 读 Windows 当前用户的 Internet 代理设置；`ProxyEnable` 非 1 时不取手动代理，只看自动配置脚本。 */
async function readWindows(runCommand: RunCommand, timeoutMs: number): Promise<OsRead> {
  const output = await runWithTimeout(
    runCommand,
    "reg",
    ["query", INTERNET_SETTINGS_KEY],
    timeoutMs,
  );
  const values = parseRegQueryOutput(output);
  const unsupported: UnsupportedSystemProxy[] = [];
  if ((values.AutoConfigURL ?? "").trim()) unsupported.push("auto_config_script");
  const enabled = /^(0x0*1|1)$/i.test((values.ProxyEnable ?? "").trim());
  if (!enabled) {
    return { http: null, https: null, bypass: [], ignoredBypass: 0, unsupported };
  }
  const server = parseRegistryProxyServer(values.ProxyServer ?? "");
  const override = parseRegistryProxyOverride(values.ProxyOverride ?? "");
  for (const item of server.unsupported) if (!unsupported.includes(item)) unsupported.push(item);
  return {
    http: server.http,
    https: server.https,
    bypass: override.bypass,
    ignoredBypass: override.ignoredBypass,
    unsupported,
  };
}

/**
 * 读取系统代理。
 *
 * 操作系统设置优先，环境变量其次；命令失败或超时抛 `system_proxy_unreadable`。
 * `now` 与 `env`、`platform`、`runCommand` 都可注入，供单测使用。
 */
export async function readSystemProxy(
  deps: {
    platform?: NodeJS.Platform;
    env?: Readonly<Record<string, string | undefined>>;
    runCommand?: RunCommand;
    now?: () => number;
    timeoutMs?: number;
  } = {},
): Promise<SystemProxyRead> {
  const platform = deps.platform ?? process.platform;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const timeoutMs = deps.timeoutMs ?? COMMAND_TIMEOUT_MS;

  let os: OsRead | null = null;
  if (platform === "win32") os = await readWindows(runCommand, timeoutMs);
  else if (platform === "darwin") {
    os = parseScutilProxy(await runWithTimeout(runCommand, "scutil", ["--proxy"], timeoutMs));
  }

  const none = { http: null, https: null };
  const noCredentials = { http: null, https: null };
  const build = (
    source: SystemProxySnapshot["source"],
    parsed: ParsedSystemProxy,
    credentials: SystemProxyRead["credentials"],
  ): SystemProxyRead => ({
    snapshot: {
      platform: platform === "win32" || platform === "darwin" ? platform : "other",
      source,
      http: parsed.http,
      https: parsed.https,
      bypass: parsed.bypass,
      ignoredBypass: parsed.ignoredBypass,
      unsupported: parsed.unsupported,
      readAt: (deps.now ?? Date.now)(),
    },
    credentials,
  });

  if (os && (os.http || os.https)) return build("os", os, noCredentials);

  const env = parseEnvProxy(deps.env ?? process.env);
  if (env.http || env.https) {
    const { credentials, ...parsed } = env;
    return build("environment", parsed, credentials);
  }
  // 两处都没有可用的手动代理：只把「看到了但不支持」的形态报出来。
  const unsupported = [...(os?.unsupported ?? [])];
  for (const item of env.unsupported) if (!unsupported.includes(item)) unsupported.push(item);
  return build("none", { ...none, bypass: [], ignoredBypass: 0, unsupported }, noCredentials);
}
