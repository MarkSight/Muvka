import { describe, expect, it } from "vitest";
import {
  OUTBOUND_PASSWORD_MASK,
  OutboundNetworkDraftSchema,
  OutboundNetworkSaveSchema,
  OutboundNetworkStoredSchema,
  OutboundNetworkViewSchema,
  isValidBypassRule,
} from "./outboundNetwork.js";

const custom = { scheme: "http", host: "proxy.example.com", port: 8080, username: "user" };
const save = {
  expectedRevision: 0,
  mode: "custom",
  custom,
  bypass: [],
  remoteMedia: "proxy",
};

/** 失败时返回第一个问题的路径，便于断言按下标报错。 */
function issuePaths(value: unknown): (string | number)[][] {
  const result = OutboundNetworkSaveSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path);
}

describe("OutboundNetworkSaveSchema 自定义代理", () => {
  it("接受主机名与 IPv6 字面量，密码缺省 / 掩码都视为保留", () => {
    expect(OutboundNetworkSaveSchema.safeParse(save).success).toBe(true);
    expect(
      OutboundNetworkSaveSchema.safeParse({
        ...save,
        custom: { ...custom, host: "fd00::1", password: OUTBOUND_PASSWORD_MASK },
      }).success,
    ).toBe(true);
  });

  it("用户名含冒号、凭证含 CR/LF 被拒", () => {
    expect(issuePaths({ ...save, custom: { ...custom, username: "a:b" } })).toContainEqual([
      "custom",
      "username",
    ]);
    expect(issuePaths({ ...save, custom: { ...custom, username: "a\r\nb" } })).toContainEqual([
      "custom",
      "username",
    ]);
    expect(issuePaths({ ...save, custom: { ...custom, password: "pw\nx" } })).toContainEqual([
      "custom",
      "password",
    ]);
  });

  it("主机带 userinfo、协议、路径、方括号或端口越界被拒", () => {
    for (const host of [
      "u:p@h.example",
      "http://h.example",
      "h.example/path",
      "[::1]",
      "h .example",
      "",
    ]) {
      expect(issuePaths({ ...save, custom: { ...custom, host } }), host).toContainEqual([
        "custom",
        "host",
      ]);
    }
    for (const port of [0, 65536, 80.5]) {
      expect(issuePaths({ ...save, custom: { ...custom, port } }), String(port)).toContainEqual([
        "custom",
        "port",
      ]);
    }
  });

  it("自定义模式必须带 custom；其他模式允许保留 custom 为 null", () => {
    expect(issuePaths({ ...save, custom: null })).toContainEqual(["custom"]);
    expect(
      OutboundNetworkSaveSchema.safeParse({ ...save, mode: "direct", custom: null }).success,
    ).toBe(true);
  });

  it("拒绝多余字段与负的 expectedRevision", () => {
    expect(OutboundNetworkSaveSchema.safeParse({ ...save, extra: 1 }).success).toBe(false);
    expect(OutboundNetworkSaveSchema.safeParse({ ...save, expectedRevision: -1 }).success).toBe(
      false,
    );
  });
});

describe("直连规则", () => {
  it("逐行按下标报错，空行忽略", () => {
    const paths = issuePaths({
      ...save,
      bypass: ["example.com", "", "bad host!", "10.0.0.0/8", "10.0.0.0/33"],
    });
    expect(paths).toEqual([
      ["bypass", 2],
      ["bypass", 4],
    ]);
  });

  it("接受精确、后缀、字面量、CIDR 与 <local>，大小写不敏感", () => {
    for (const rule of [
      "example.com",
      ".example.com",
      "*.Example.COM",
      "192.168.1.5",
      "fd00::1",
      "10.0.0.0/8",
      "fd00::/8",
      "<local>",
      "<LOCAL>",
      "  intranet  ",
    ]) {
      expect(isValidBypassRule(rule), rule).toBe(true);
    }
    for (const rule of [
      "",
      "a b",
      "http://x.com",
      "x.com/path",
      "999.1.1.1",
      "*",
      "a..b",
      "1.2.3.4/x",
    ]) {
      expect(isValidBypassRule(rule), rule).toBe(false);
    }
  });

  it("最多 64 条", () => {
    const rules = Array.from({ length: 65 }, (_, index) => `h${index}.example.com`);
    expect(OutboundNetworkSaveSchema.safeParse({ ...save, bypass: rules }).success).toBe(false);
    expect(
      OutboundNetworkSaveSchema.safeParse({ ...save, bypass: rules.slice(0, 64) }).success,
    ).toBe(true);
  });
});

describe("视图与持久化形状", () => {
  it("视图只允许掩码或空串作为密码，不能携带明文", () => {
    const view = {
      mode: "custom",
      custom: { ...custom, passwordSet: true, password: OUTBOUND_PASSWORD_MASK },
      bypass: [],
      remoteMedia: "proxy",
      revision: 3,
    };
    expect(OutboundNetworkViewSchema.safeParse(view).success).toBe(true);
    expect(
      OutboundNetworkViewSchema.safeParse({
        ...view,
        custom: { ...view.custom, password: "secret" },
      }).success,
    ).toBe(false);
  });

  it("持久化形状只存密钥引用，不存密码字段", () => {
    const stored = {
      version: 1,
      mode: "custom",
      custom: { ...custom, passwordRef: "secret://network/outbound-proxy/password/2" },
      bypass: [],
      remoteMedia: "direct_pinned",
      revision: 2,
      updatedAt: 1,
      updatedBy: "usr_1",
    };
    expect(OutboundNetworkStoredSchema.safeParse(stored).success).toBe(true);
    expect(
      OutboundNetworkStoredSchema.safeParse({
        ...stored,
        custom: { ...stored.custom, password: "x" },
      }).success,
    ).toBe(false);
    expect(OutboundNetworkStoredSchema.safeParse({ ...stored, version: 2 }).success).toBe(false);
  });

  it("草稿 schema 不要求 expectedRevision", () => {
    const { expectedRevision: _unused, ...draft } = save;
    expect(OutboundNetworkDraftSchema.safeParse(draft).success).toBe(true);
  });
});
