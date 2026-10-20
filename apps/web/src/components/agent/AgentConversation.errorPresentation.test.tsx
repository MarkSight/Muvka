import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  locale: "en",
  error: null as Error | null,
  historyError: false,
  turn: null as unknown,
  messages: [] as unknown[],
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({
      t: DICTIONARIES[harness.locale as keyof typeof DICTIONARIES],
      locale: harness.locale,
    }),
  };
});
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: harness.messages,
    error: harness.error,
    status: harness.error ? "error" : "ready",
    sendMessage: vi.fn(),
    stop: vi.fn(),
    setMessages: vi.fn(),
    resumeStream: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: (options: { queryKey: unknown[] }) =>
    options.queryKey[0] === "agent-history"
      ? {
          data: { messages: [], turn: harness.turn, revision: 1 },
          isLoading: false,
          isError: harness.historyError,
          error: harness.error,
          refetch: vi.fn(),
        }
      : { data: undefined, isLoading: false },
}));
vi.mock("../settings/ModelPicker", () => ({ ModelPicker: () => null }));
import { AgentConversation } from "./AgentConversation";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const rawError =
  'Type validation failed: {"type":"tool-output-available","toolCallId":"call_private","output":{"error":{"code":"workflow_task_wrong_stage"}},"isError":true}; invalid_union';
function visibleText() {
  const element = document.createElement("div");
  element.innerHTML = renderToStaticMarkup(<AgentConversation projectId="fixture" />);
  return element.textContent ?? "";
}

describe("AgentConversation error presentation", () => {
  beforeEach(() => {
    harness.error = null;
    harness.historyError = false;
    harness.turn = null;
    harness.messages = [];
  });
  for (const locale of ["en", "zh", "ja"] as const) {
    it(`regression: ${locale} 实时与历史失败不显示内部校验过程（2026-10-20）`, () => {
      harness.locale = locale;
      harness.error = new Error(rawError);
      expect(visibleText()).toContain(DICTIONARIES[locale].agentResponseFailed);
      expect(visibleText()).not.toMatch(
        /Type validation failed|call_private|invalid_union|workflow_task_wrong_stage/,
      );
      harness.error = null;
      harness.turn = { id: "turn_fixture", state: "failed", error: rawError };
      expect(visibleText()).toContain(DICTIONARIES[locale].agentResponseFailed);
      expect(visibleText()).not.toMatch(/Type validation failed|call_private|invalid_union/);
    });
    it(`${locale} 历史加载与工具异常同样摘要，正常回复保留`, () => {
      harness.locale = locale;
      harness.historyError = true;
      harness.error = new Error(rawError);
      expect(visibleText()).toContain(DICTIONARIES[locale].agentResponseFailed);
      expect(visibleText()).toContain(DICTIONARIES[locale].retry);
      expect(visibleText()).not.toContain("invalid_union");
      harness.historyError = false;
      harness.error = null;
      harness.messages = [
        {
          id: "assistant_fixture",
          role: "assistant",
          parts: [
            { type: "text", text: "Normal reply preserved" },
            {
              type: "dynamic-tool",
              toolName: "read_project_state",
              toolCallId: "tool_fixture",
              state: "output-error",
              input: {},
              errorText: rawError,
            },
          ],
        },
      ];
      const text = visibleText();
      expect(text).toContain("Normal reply preserved");
      expect(text).toContain(DICTIONARIES[locale].agentResponseFailed);
      expect(text).not.toMatch(/Type validation failed|call_private|invalid_union/);
    });
  }
});
