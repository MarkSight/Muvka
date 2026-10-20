import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { chatErrorMessage, coerceChatError } from "./error";

describe("coerceChatError", () => {
  it("converts browser events into readable errors", () => {
    const error = coerceChatError(new Event("error"));

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("Chat request failed");
    expect(error.message).not.toBe("[object Event]");
  });
});

// 回归记录：docs/fixlog/2026-10-20-agent-error-presentation.md；复现截图中的 SDK 校验载荷形状。
const validationError =
  'Type validation failed: Value: {"type":"tool-output-available","toolCallId":"call_fixture","output":{"error":{"code":"workflow_task_wrong_stage"}},"isError":true}. Error message: [{"code":"invalid_union","errors":[{"code":"invalid_value","path":["type"]}]}]';

describe("chatErrorMessage", () => {
  for (const [locale, t] of Object.entries(DICTIONARIES)) {
    it(`regression: 协议校验错误不暴露给用户（2026-10-20，${locale}）`, () => {
      expect(chatErrorMessage(new Error(validationError), t)).toBe(t.agentResponseFailed);
      expect(chatErrorMessage(validationError, t)).toBe(t.agentResponseFailed);
    });
    it(`${locale}: unknown errors and invalid values use the localized summary`, () => {
      for (const value of [
        undefined,
        null,
        "",
        "  ",
        {},
        12,
        new Event("error"),
        new Error("Internal exception at fixture.ts:42"),
        '{"error":"timeout","output":"private"}',
      ]) {
        expect(chatErrorMessage(value, t)).toBe(t.agentResponseFailed);
      }
    });
    it(`${locale}: stable codes retain actionable messages without forwarding raw data`, () => {
      expect(chatErrorMessage(new Error("timeout"), t)).toBe(t.diagnosticCode_timeout);
      expect(chatErrorMessage("model_not_configured", t)).toBe(t.errModelNotConfigured);
      expect(chatErrorMessage("network_unreachable", t)).toBe(t.errNetwork);
      expect(chatErrorMessage('timeout: {"output":"private"}', t)).toBe(t.agentResponseFailed);
    });
    it(`${locale}: recall failure preserves its meaning and rejects payload suffixes`, () => {
      expect(chatErrorMessage("agent_recall_failed:db_error", t)).toBe(
        t.agentRecallFailedError.replace("{code}", "db_error"),
      );
      expect(chatErrorMessage('agent_recall_failed:{"private":"payload"}', t)).toBe(
        t.agentResponseFailed,
      );
    });
  }
});
