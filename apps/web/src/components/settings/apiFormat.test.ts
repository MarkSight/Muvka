import { describe, expect, it } from "vitest";
import { API_FORMATS, API_FORMAT_PRESETS, apiFormatOf, applyApiFormat } from "./apiFormat";

// 回归来源：docs/fixlog/2026-10-07-文本连接API格式.md。

const defaultEndpoints = {
  submitPath: "",
  pollPath: "",
  authHeader: "Authorization",
  authPrefix: "Bearer ",
};

describe("文本连接的 API 格式预设", () => {
  it("默认端点（Authorization + Bearer）读成 Chat Completions", () => {
    expect(apiFormatOf(defaultEndpoints)).toBe("chat_completions");
  });

  it("x-api-key 读成 Anthropic Messages，大小写与空白不影响判定", () => {
    expect(apiFormatOf({ ...defaultEndpoints, authHeader: "x-api-key", authPrefix: "" })).toBe(
      "anthropic_messages",
    );
    expect(apiFormatOf({ ...defaultEndpoints, authHeader: " X-Api-Key " })).toBe(
      "anthropic_messages",
    );
  });

  it("应用格式时写出该格式的认证头与前缀（前缀里的尾随空格照抄）", () => {
    expect(applyApiFormat("anthropic_messages", defaultEndpoints)).toEqual({
      ...defaultEndpoints,
      authHeader: "x-api-key",
      authPrefix: "",
    });
    expect(
      applyApiFormat("chat_completions", { ...defaultEndpoints, authHeader: "x-api-key" }),
    ).toEqual({ ...defaultEndpoints, authHeader: "Authorization", authPrefix: "Bearer " });
  });

  it("不碰提交路径：同一 provider 的媒体模型继承 provider 级端点", () => {
    const media = { ...defaultEndpoints, submitPath: "/images/generations" };
    expect(applyApiFormat("anthropic_messages", media).submitPath).toBe("/images/generations");
  });

  it("三个格式都有预设，且只有 Responses 没有适配器", () => {
    expect(Object.keys(API_FORMAT_PRESETS).sort()).toEqual([...API_FORMATS].sort());
    expect(API_FORMAT_PRESETS.chat_completions.transport).toBe("openai_compatible");
    expect(API_FORMAT_PRESETS.anthropic_messages.transport).toBe("anthropic");
    expect(API_FORMAT_PRESETS.responses.transport).toBeNull();
  });
});
