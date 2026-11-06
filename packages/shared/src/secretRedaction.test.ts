import { describe, expect, it } from "vitest";
import { redactSecretValues, redactUrl } from "./secretRedaction.js";

describe("redactSecretValues", () => {
  it("redacts the entire URL before known secrets and encoded secrets", () => {
    const text = "GET https://host.example/path?q=known-secret&token=xyz and known%2Fsecret";
    expect(redactSecretValues(text, ["known-secret", "known/secret"])).toBe(
      "GET https://host.example/path?q=[redacted]&token=[redacted] and [redacted]",
    );
  });
  it("替换文本中所有出现的秘密值，长的先替换", () => {
    expect(
      redactSecretValues("key=sk-abcdef and sk-abcdef-long", ["sk-abcdef", "sk-abcdef-long"]),
    ).toBe("key=[redacted] and [redacted]");
  });

  it("短于 4 个字符的值不替换，空串被忽略", () => {
    expect(redactSecretValues("abc abc", ["abc", ""])).toBe("abc abc");
    expect(redactSecretValues("abcd abc", ["abcd"])).toBe("[redacted] abc");
  });

  it("文本里的 URL 同时被剥掉 userinfo 与敏感查询参数值", () => {
    const text = "GET https://user:pw@api.example.com/v1/x?api_key=SECRETVALUE&model=m failed";
    const out = redactSecretValues(text, []);
    expect(out).toBe("GET https://api.example.com/v1/x?api_key=[redacted]&model=m failed");
  });

  it("秘密值出现在 userinfo 或查询串里也被替换", () => {
    const out = redactSecretValues("https://tok-12345:x@h.example/p?q=tok-12345", ["tok-12345"]);
    expect(out).not.toContain("tok-12345");
  });
});

describe("redactUrl", () => {
  it("去掉 userinfo，只脱敏名称匹配 key/token/secret/signature/auth/credential 的参数值", () => {
    expect(redactUrl("https://u:p@host.example/a?Token=1&X-Signature=2&page=3#frag")).toBe(
      "https://host.example/a?Token=[redacted]&X-Signature=[redacted]&page=3#frag",
    );
  });

  it("没有查询串或 userinfo 时原样返回", () => {
    expect(redactUrl("https://host.example/a/b")).toBe("https://host.example/a/b");
  });

  it("无法解析的字符串也不抛错，查询参数仍被脱敏", () => {
    expect(redactUrl("not a url?token=abc")).toBe("not a url?token=[redacted]");
  });
});
