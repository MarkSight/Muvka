/**
 * 出站线路判定与系统代理文本解析（D-903 / D-904）：全部是纯函数，不读真实系统设置、不触网。
 *
 * 安全口径：路由判定只在「已放行」的请求之间选线路；放行判定（`resolveSafeOutboundTarget`）
 * 与线路无关，三种模式下对同一批危险地址的结论必须完全一致。
 */
import { describe, expect, it } from "vitest";
import { type OutboundPurpose, resolveSafeOutboundTarget } from "./outboundPolicy";
import {
  type EffectiveOutboundConfig,
  type ProxyEndpoint,
  decideOutboundRoute,
  matchesBypass,
  parseBypassRule,
  parseEnvProxy,
  parseRegQueryOutput,
  parseRegistryProxyOverride,
  parseRegistryProxyServer,
  parseScutilProxy,
} from "./outboundRoute";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const proxyEndpoint = (host = "proxy.corp", port = 3128): ProxyEndpoint => ({
  scheme: "http",
  host,
  port,
  auth: null,
  source: "custom",
});

function proxyConfig(
  overrides: Partial<Extract<EffectiveOutboundConfig, { kind: "proxy" }>> = {},
): EffectiveOutboundConfig {
  return {
    kind: "proxy",
    revision: 1,
    http: proxyEndpoint(),
    https: proxyEndpoint(),
    bypass: [],
    remoteMedia: "proxy",
    ...overrides,
  };
}

const DIRECT: EffectiveOutboundConfig = { kind: "direct", revision: 1, reason: "mode_direct" };
const UNAVAILABLE: EffectiveOutboundConfig = {
  kind: "unavailable",
  revision: 1,
  code: "system_proxy_unsupported",
};

const rules = (...texts: string[]) =>
  texts.map((text) => {
    const rule = parseBypassRule(text);
    if (!rule) throw new Error(`rule rejected: ${text}`);
    return rule;
  });

/** 先放行判定、后选线路，与生产调用顺序一致；放行判定拒绝时根本走不到线路。 */
async function route(
  raw: string,
  purpose: OutboundPurpose,
  config: EffectiveOutboundConfig,
  extra: {
    resolved?: Parameters<typeof decideOutboundRoute>[0]["resolved"];
    allowed?: boolean;
  } = {},
) {
  const target = await resolveSafeOutboundTarget(
    raw,
    purpose,
    publicLookup,
    extra.allowed ? [new URL(raw).origin] : [],
  );
  return decideOutboundRoute({
    url: target.url,
    purpose,
    target: target.pinnedAddress ? { pinnedAddress: target.pinnedAddress } : {},
    allowedPrivateOrigin: extra.allowed ?? false,
    config,
    resolved: extra.resolved ?? "not_needed",
  });
}

describe("system proxy text parsing (D-903)", () => {
  it("parses single and per-scheme registry proxy values and drops socks entries", () => {
    expect(parseRegistryProxyServer("proxy.corp:8080")).toEqual({
      http: { host: "proxy.corp", port: 8080, hasAuth: false },
      https: { host: "proxy.corp", port: 8080, hasAuth: false },
      unsupported: [],
    });
    expect(parseRegistryProxyServer("http=h1:81;https=h2:82;socks=s1:1080;ftp=f1:21")).toEqual({
      http: { host: "h1", port: 81, hasAuth: false },
      https: { host: "h2", port: 82, hasAuth: false },
      unsupported: ["socks"],
    });
    // 只有 SOCKS 时两个协议都没有端点
    expect(parseRegistryProxyServer("socks=s1:1080")).toEqual({
      http: null,
      https: null,
      unsupported: ["socks"],
    });
    expect(parseRegistryProxyServer("http://proxy.corp:3128")).toMatchObject({
      http: { host: "proxy.corp", port: 3128 },
    });
    expect(parseRegistryProxyServer("garbage")).toEqual({
      http: null,
      https: null,
      unsupported: [],
    });
    expect(parseRegistryProxyServer("host:99999")).toEqual({
      http: null,
      https: null,
      unsupported: [],
    });
    expect(
      parseRegQueryOutput(
        [
          "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
          "    ProxyEnable    REG_DWORD    0x1",
          "    ProxyServer    REG_SZ    http=h1:81;https=h2:82",
          "    ProxyOverride    REG_SZ    <local>;*.corp",
        ].join("\r\n"),
      ),
    ).toEqual({
      ProxyEnable: "0x1",
      ProxyServer: "http=h1:81;https=h2:82",
      ProxyOverride: "<local>;*.corp",
    });
  });

  it("maps registry override wildcards and <local> to bypass rules", () => {
    expect(
      parseRegistryProxyOverride(
        "<local>;*.corp;10.*;192.168.*;172.16.*;127.0.0.1;intranet.example.com;foo*bar;*",
      ),
    ).toEqual({
      bypass: [
        "<local>",
        "*.corp",
        "10.0.0.0/8",
        "192.168.0.0/16",
        "172.16.0.0/16",
        "127.0.0.1",
        "intranet.example.com",
      ],
      ignoredBypass: 2,
    });
    expect(parseRegistryProxyOverride("")).toEqual({ bypass: [], ignoredBypass: 0 });
    expect(parseRegistryProxyOverride("10.1.2.*")).toEqual({
      bypass: ["10.1.2.0/24"],
      ignoredBypass: 0,
    });
  });

  it("parses scutil output including short CIDR exceptions and simple-host exclusion", () => {
    const output = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : 192.168.*
    3 : weird*entry
  }
  ExcludeSimpleHostnames : 1
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : proxy.mac
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : secure.mac
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : socks.mac
}`;
    expect(parseScutilProxy(output)).toEqual({
      http: { host: "proxy.mac", port: 8080, hasAuth: false },
      https: { host: "secure.mac", port: 8443, hasAuth: false },
      bypass: ["*.local", "169.254.0.0/16", "192.168.0.0/16", "<local>"],
      ignoredBypass: 1,
      unsupported: ["socks"],
    });
    expect(
      parseScutilProxy(
        "<dictionary> {\n  HTTPEnable : 0\n  ProxyAutoConfigEnable : 1\n  ProxyAutoDiscoveryEnable : 1\n}",
      ),
    ).toEqual({
      http: null,
      https: null,
      bypass: [],
      ignoredBypass: 0,
      unsupported: ["auto_config_script", "auto_detect"],
    });
  });

  it("reads lowercase env proxies before uppercase and decodes credentials without exposing them in the snapshot", () => {
    const parsed = parseEnvProxy({
      https_proxy: "http://us%40er:p%3Ass@lower.corp:3128",
      HTTPS_PROXY: "http://upper.corp:1",
      HTTP_PROXY: "http://plain.corp:8080",
      no_proxy: "localhost,.corp, 10.0.0.0/8 ,*.internal",
      NO_PROXY: "ignored.example",
      ALL_PROXY: "socks5://s:1080",
    });
    expect(parsed.http).toEqual({ host: "plain.corp", port: 8080, hasAuth: false });
    expect(parsed.https).toEqual({ host: "lower.corp", port: 3128, hasAuth: true });
    expect(parsed.bypass).toEqual(["localhost", ".corp", "10.0.0.0/8", "*.internal"]);
    expect(parsed.unsupported).toEqual(["socks"]);
    // 凭证只在单独的字段里，不进入快照形状
    expect(parsed.credentials.https).toEqual({ username: "us@er", password: "p:ss" });
    expect(parsed.credentials.http).toBeNull();
    expect(JSON.stringify({ ...parsed, credentials: undefined })).not.toContain("p:ss");
    expect(JSON.stringify({ ...parsed, credentials: undefined })).not.toContain("us@er");

    expect(parseEnvProxy({ NO_PROXY: "*" }).bypass).toEqual(["*"]);
    expect(parseEnvProxy({ HTTPS_PROXY: "socks5://x:1" })).toMatchObject({
      https: null,
      unsupported: ["socks"],
    });
    expect(parseEnvProxy({})).toEqual({
      http: null,
      https: null,
      bypass: [],
      ignoredBypass: 0,
      unsupported: [],
      credentials: { http: null, https: null },
    });
  });
});

describe("bypass rules", () => {
  it("parses the documented syntax and rejects what the shared validator rejects", () => {
    expect(parseBypassRule("  Example.COM ")).toMatchObject({ kind: "exact", host: "example.com" });
    expect(parseBypassRule("*.example.com")).toMatchObject({ kind: "suffix", host: "example.com" });
    expect(parseBypassRule(".example.com")).toMatchObject({ kind: "suffix", host: "example.com" });
    expect(parseBypassRule("10.0.0.0/8")).toMatchObject({ kind: "cidr" });
    expect(parseBypassRule("fd00::/8")).toMatchObject({ kind: "cidr" });
    expect(parseBypassRule("203.0.113.9")).toMatchObject({ kind: "cidr" });
    expect(parseBypassRule("<local>")).toMatchObject({ kind: "local" });
    for (const bad of ["", "   ", "a b", "http://x", "10.0.0.0/33", "foo*bar", "*"]) {
      expect(parseBypassRule(bad)).toBeNull();
    }
    expect(parseBypassRule("*", "system")).toMatchObject({ kind: "all", source: "system" });
  });

  it("matches hosts, suffixes, CIDR ranges and single-label names", () => {
    const set = rules("example.com", "*.corp", "10.0.0.0/8", "fd00::/8", "<local>");
    expect(matchesBypass("example.com", set)).toBe(true);
    expect(matchesBypass("EXAMPLE.com", set)).toBe(true);
    expect(matchesBypass("www.example.com", set)).toBe(false);
    expect(matchesBypass("a.b.corp", set)).toBe(true);
    expect(matchesBypass("corp", set)).toBe(true);
    expect(matchesBypass("notcorp", set)).toBe(true); // 单标签，命中 <local>
    expect(matchesBypass("evil-corp.com", set)).toBe(false);
    expect(matchesBypass("10.2.3.4", set)).toBe(true);
    expect(matchesBypass("11.2.3.4", set)).toBe(false);
    expect(matchesBypass("[fd00::5]", set)).toBe(true);
    expect(matchesBypass("fe80::1", set)).toBe(false);
    expect(matchesBypass("a.example.org", rules("203.0.113.9"))).toBe(false);
  });
});

describe("decideOutboundRoute (D-904)", () => {
  const DANGEROUS = [
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://169.254.169.254/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://2130706433/",
  ];

  it("policy verdicts are identical in direct, system and custom modes", async () => {
    const modes: EffectiveOutboundConfig[] = [
      DIRECT,
      proxyConfig(),
      proxyConfig({ bypass: rules("10.0.0.0/8") }),
    ];
    for (const url of DANGEROUS) {
      for (const config of modes) {
        await expect(route(url, "remote_media", config)).rejects.toMatchObject({
          code: "url_forbidden",
        });
      }
    }
    // 混合解析与解析到私网的主机名同样被拒，与模式无关
    const mixed = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    const privateOnly = async () => [{ address: "192.168.1.9", family: 4 }];
    for (const lookupFn of [mixed, privateOnly]) {
      await expect(
        resolveSafeOutboundTarget("https://media.example/x", "remote_media", lookupFn),
      ).rejects.toMatchObject({
        code: "url_forbidden",
      });
    }
  });

  it("localhost, private literals and single-label hosts always route direct", async () => {
    const config = proxyConfig();
    for (const [url, reason] of [
      ["http://localhost:8188/", "builtin_local"],
      ["http://comfy.localhost/", "builtin_local"],
      ["http://127.0.0.1:8188/", "builtin_local"],
      ["http://192.168.1.20/", "builtin_local"],
      ["http://[fd00::1]/", "builtin_local"],
      ["http://nas/", "builtin_local"],
    ] as const) {
      expect(await route(url, "provider", config)).toEqual({
        kind: "direct",
        pinned: false,
        reason,
      });
    }
    // 即使配置不可用，内置本地路由也不受影响
    expect(await route("http://127.0.0.1:8188/", "provider", UNAVAILABLE)).toMatchObject({
      kind: "direct",
    });
  });

  it("provider hosts that resolve only to private addresses route direct", async () => {
    const config = proxyConfig();
    const url = "https://gpu.tailnet.example/api";
    const privateAddr = [{ address: "100.64.0.8", family: 4 }];
    expect(await route(url, "provider", config, { resolved: privateAddr })).toEqual({
      kind: "direct",
      pinned: false,
      reason: "resolved_private",
    });
    // 含公网地址、解析失败或不需要解析：继续按协议选代理
    for (const resolved of [
      [...privateAddr, { address: "93.184.216.34", family: 4 }],
      "unresolved" as const,
      "not_needed" as const,
    ]) {
      expect(await route(url, "provider", config, { resolved })).toMatchObject({ kind: "proxy" });
    }
    // 白名单 origin 与 provider 同口径
    expect(
      await route(url, "remote_media", config, { resolved: privateAddr, allowed: true }),
    ).toMatchObject({
      kind: "direct",
      reason: "resolved_private",
    });
  });

  it("a bypass entry never turns a rejected remote media URL into an allowed one", async () => {
    const config = proxyConfig({ bypass: rules("169.254.169.254", "10.0.0.0/8", "127.0.0.1") });
    await expect(
      route("http://169.254.169.254/latest", "remote_media", config),
    ).rejects.toMatchObject({
      code: "url_forbidden",
    });
    await expect(route("http://10.1.1.1/x", "remote_media", config)).rejects.toMatchObject({
      code: "url_forbidden",
    });
    // 公网主机命中直连列表：只改线路（仍带固定地址）
    const listed = proxyConfig({ bypass: rules("media.example"), https: proxyEndpoint() });
    expect(await route("https://media.example/a.png", "remote_media", listed)).toEqual({
      kind: "direct",
      pinned: true,
      reason: "user_bypass",
    });
    const system = proxyConfig({
      bypass: [parseBypassRule("media.example", "system")].filter((rule) => rule !== null),
    });
    expect(await route("https://media.example/a.png", "provider", system)).toMatchObject({
      reason: "system_bypass",
    });
  });

  it("remote media follows the remoteMedia switch", async () => {
    const url = "https://media.example/a.png";
    expect(await route(url, "remote_media", proxyConfig({ remoteMedia: "proxy" }))).toMatchObject({
      kind: "proxy",
      endpoint: { host: "proxy.corp" },
    });
    expect(await route(url, "remote_media", proxyConfig({ remoteMedia: "direct_pinned" }))).toEqual(
      {
        kind: "direct",
        pinned: true,
        reason: "remote_media_direct",
      },
    );
    // provider 用途不受 remoteMedia 开关影响
    expect(
      await route(url, "provider", proxyConfig({ remoteMedia: "direct_pinned" })),
    ).toMatchObject({
      kind: "proxy",
    });
    // 直连模式下远程素材仍固定已验证地址
    expect(await route(url, "remote_media", DIRECT)).toEqual({
      kind: "direct",
      pinned: true,
      reason: "mode_direct",
    });
    expect(await route(url, "provider", DIRECT)).toEqual({
      kind: "direct",
      pinned: false,
      reason: "mode_direct",
    });
  });

  it("picks the endpoint by target scheme and goes direct when that scheme has none", async () => {
    const config = proxyConfig({ http: null, https: proxyEndpoint("secure.corp", 8443) });
    expect(await route("https://api.example.com/", "provider", config)).toMatchObject({
      kind: "proxy",
      endpoint: { host: "secure.corp", port: 8443 },
    });
    expect(await route("http://api.example.com/", "provider", config)).toEqual({
      kind: "direct",
      pinned: false,
      reason: "no_proxy_for_scheme",
    });
  });

  it("unavailable config blocks proxied targets but keeps builtin local routes direct", async () => {
    expect(await route("https://api.example.com/", "provider", UNAVAILABLE)).toEqual({
      kind: "blocked",
      code: "system_proxy_unsupported",
    });
    expect(await route("https://media.example/a.png", "remote_media", UNAVAILABLE)).toEqual({
      kind: "blocked",
      code: "system_proxy_unsupported",
    });
    expect(await route("http://nas/", "provider", UNAVAILABLE)).toMatchObject({
      kind: "direct",
      reason: "builtin_local",
    });
    expect(await route("http://localhost/", "provider", UNAVAILABLE)).toMatchObject({
      kind: "direct",
    });
  });
});
