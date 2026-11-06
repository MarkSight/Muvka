/**
 * 有效出站配置（`outboundNetworkSettings.ts`）的行为测试：持久化设置 + 密钥 + 系统探测折叠成一份
 * 有效配置；任何读不到的前提都 fail-closed 成 `unavailable`，不静默改直连。
 */
import { createDb, runMigrations } from "@muvka/db";
import { OUTBOUND_NETWORK_SETTING_KEY } from "@muvka/shared";
import type { OutboundNetworkStored } from "@muvka/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEffectiveConfig,
  cachedDispatcher,
  currentOutboundConfig,
  forceRefreshSystemProxy,
  publishOutboundNetworkState,
  readOutboundNetworkStored,
  resetOutboundNetworkStateForTests,
} from "./outboundNetworkSettings";
import { networkSecretRef, writeNetworkSecret } from "./secrets";
import type { SystemProxyRead } from "./systemProxy";

function stored(overrides: Partial<OutboundNetworkStored> = {}): OutboundNetworkStored {
  return {
    version: 1,
    mode: "custom",
    custom: {
      scheme: "http",
      host: "proxy.test",
      port: 3128,
      username: "alice",
      passwordRef: networkSecretRef("outbound-proxy/password", 2),
    },
    bypass: ["internal.test"],
    remoteMedia: "proxy",
    revision: 2,
    updatedAt: 1,
    updatedBy: "u1",
    ...overrides,
  };
}

function systemRead(overrides: Partial<SystemProxyRead["snapshot"]> = {}): SystemProxyRead {
  return {
    snapshot: {
      platform: "win32",
      source: "os",
      http: { host: "sys.test", port: 8080, hasAuth: false },
      https: { host: "sys.test", port: 8080, hasAuth: false },
      bypass: ["<local>"],
      ignoredBypass: 0,
      unsupported: [],
      readAt: 1,
      ...overrides,
    },
    credentials: { http: null, https: null },
  };
}

function db() {
  const database = createDb(":memory:");
  runMigrations(database);
  return database;
}

function putRow(database: ReturnType<typeof db>, value: string) {
  database.$client
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
    .run(OUTBOUND_NETWORK_SETTING_KEY, value);
}

afterEach(() => resetOutboundNetworkStateForTests());

describe("buildEffectiveConfig (D-902)", () => {
  it("absent settings build a direct config", () => {
    expect(buildEffectiveConfig({ stored: "absent", password: null, system: null })).toEqual({
      kind: "direct",
      revision: 0,
      reason: "mode_direct",
    });
  });

  it("a damaged settings row builds unavailable outbound_network_config_invalid", () => {
    expect(buildEffectiveConfig({ stored: "invalid", password: null, system: null })).toEqual({
      kind: "unavailable",
      revision: 0,
      code: "outbound_network_config_invalid",
    });
  });

  it("a missing password ref builds unavailable proxy_credentials_missing", () => {
    expect(buildEffectiveConfig({ stored: stored(), password: null, system: null })).toEqual({
      kind: "unavailable",
      revision: 2,
      code: "proxy_credentials_missing",
    });
  });

  it("builds a custom proxy with credentials for both schemes and user bypass rules", () => {
    const config = buildEffectiveConfig({ stored: stored(), password: "s3cret", system: null });
    expect(config.kind).toBe("proxy");
    if (config.kind !== "proxy") return;
    expect(config.https).toMatchObject({
      scheme: "http",
      host: "proxy.test",
      port: 3128,
      auth: { username: "alice", password: "s3cret" },
      source: "custom",
    });
    expect(config.http).toEqual(config.https);
    expect(config.bypass.map((rule) => rule.source)).toEqual(["user"]);
    expect(config.remoteMedia).toBe("proxy");
  });

  it("a username without a saved password ref authenticates with an empty password", () => {
    const base = stored();
    const config = buildEffectiveConfig({
      stored: stored({ custom: base.custom && { ...base.custom, passwordRef: null } }),
      password: null,
      system: null,
    });
    expect(config.kind === "proxy" && config.https?.auth).toEqual({
      username: "alice",
      password: "",
    });
  });

  it("direct mode ignores a kept custom proxy", () => {
    expect(
      buildEffectiveConfig({ stored: stored({ mode: "direct" }), password: null, system: null }),
    ).toMatchObject({ kind: "direct", reason: "mode_direct", revision: 2 });
  });

  it("system mode with only an auto-config script builds unavailable system_proxy_unsupported", () => {
    const config = buildEffectiveConfig({
      stored: stored({ mode: "system" }),
      password: null,
      system: systemRead({ http: null, https: null, unsupported: ["auto_config_script"] }),
    });
    expect(config).toMatchObject({ kind: "unavailable", code: "system_proxy_unsupported" });
  });

  it("system mode with nothing configured is direct, and an unreadable probe is unavailable", () => {
    expect(
      buildEffectiveConfig({
        stored: stored({ mode: "system" }),
        password: null,
        system: systemRead({ http: null, https: null, source: "none" }),
      }),
    ).toMatchObject({ kind: "direct", reason: "system_none" });
    expect(
      buildEffectiveConfig({
        stored: stored({ mode: "system" }),
        password: null,
        system: "unreadable",
      }),
    ).toMatchObject({ kind: "unavailable", code: "system_proxy_unreadable" });
  });

  it("system mode merges system and user bypass rules and attaches environment credentials", () => {
    const read = systemRead({ source: "environment" });
    read.credentials = { http: null, https: { username: "e", password: "p" } };
    const config = buildEffectiveConfig({
      stored: stored({ mode: "system" }),
      password: null,
      system: read,
    });
    expect(config.kind).toBe("proxy");
    if (config.kind !== "proxy") return;
    expect(config.https).toMatchObject({ source: "system_env", auth: { username: "e" } });
    expect(config.http?.auth).toBeNull();
    expect(config.bypass.map((rule) => rule.source).sort()).toEqual(["system", "user"]);
  });
});

describe("published state", () => {
  it("returns direct when nothing was published under VITEST", async () => {
    await expect(currentOutboundConfig()).resolves.toMatchObject({ kind: "direct" });
  });

  it("reads the settings row and the password secret on publish", async () => {
    const database = db();
    writeNetworkSecret(networkSecretRef("outbound-proxy/password", 2), "pw");
    putRow(database, JSON.stringify(stored()));
    publishOutboundNetworkState(database);
    expect(await currentOutboundConfig()).toMatchObject({ kind: "proxy", revision: 2 });
    expect(readOutboundNetworkStored(database)).toMatchObject({ mode: "custom" });
  });

  it("a corrupt row fails closed and unknown versions are treated as corrupt", async () => {
    const database = db();
    putRow(database, "{not json");
    expect(readOutboundNetworkStored(database)).toBe("invalid");
    putRow(database, JSON.stringify({ ...stored(), version: 9 }));
    expect(readOutboundNetworkStored(database)).toBe("invalid");
    publishOutboundNetworkState(database);
    await expect(currentOutboundConfig()).resolves.toMatchObject({
      kind: "unavailable",
      code: "outbound_network_config_invalid",
    });
  });

  it("a failed system read reuses the last good snapshot and marks it stale", async () => {
    const database = db();
    putRow(database, JSON.stringify(stored({ mode: "system" })));
    let clock = 0;
    let fail = false;
    const probe = vi.fn(async () => {
      if (fail) throw new Error("system_proxy_unreadable");
      return systemRead();
    });
    publishOutboundNetworkState(database, { readSystem: probe, now: () => clock });
    expect(await currentOutboundConfig()).toMatchObject({ kind: "proxy" });
    fail = true;
    clock = 61_000;
    // TTL 过期：先用旧值，后台刷新失败后仍保留旧快照。
    expect(await currentOutboundConfig()).toMatchObject({ kind: "proxy" });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    expect(await currentOutboundConfig()).toMatchObject({ kind: "proxy" });
    expect(await forceRefreshSystemProxy()).toMatchObject({ stale: true });
  });

  it("a system read that never succeeded is unavailable system_proxy_unreadable", async () => {
    const database = db();
    putRow(database, JSON.stringify(stored({ mode: "system" })));
    publishOutboundNetworkState(database, {
      readSystem: async () => {
        throw new Error("system_proxy_unreadable");
      },
    });
    await expect(currentOutboundConfig()).resolves.toMatchObject({
      kind: "unavailable",
      code: "system_proxy_unreadable",
    });
  });

  it("a revision change closes the previous proxy dispatcher", () => {
    const database = db();
    putRow(database, JSON.stringify(stored({ mode: "direct", revision: 1 })));
    publishOutboundNetworkState(database);
    const first = { close: vi.fn(async () => {}) };
    expect(cachedDispatcher("proxy:a", () => first)).toBe(first);
    expect(cachedDispatcher("proxy:a", () => ({ close: vi.fn() }))).toBe(first);

    // 同 revision 重新发布不关闭。
    publishOutboundNetworkState(database);
    expect(first.close).not.toHaveBeenCalled();

    putRow(database, JSON.stringify(stored({ mode: "direct", revision: 2 })));
    publishOutboundNetworkState(database);
    expect(first.close).toHaveBeenCalledTimes(1);
    const second = { close: vi.fn(async () => {}) };
    expect(cachedDispatcher("proxy:a", () => second)).toBe(second);
  });
});
