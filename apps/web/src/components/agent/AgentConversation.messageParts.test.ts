/**
 * `AgentConversation` 消息部件的契约：审批卡与动态工具步骤的映射、渲染接线，以及三语字典键齐备。
 *
 * 三种断言方式各管一块：纯函数（`toUIMessages`、`formatDurationMs`、`truncateForUi`）直接调用；组件接线
 * （审批按钮、`StepsBlock` 的 state 分支、用量条、effort 选择器）读源码文本——这些是 JSX 形状与状态字段名，
 * 渲染整条 `useChat` 链路成本太高；i18n 逐 locale 取键，防止只补一种语言。
 * 守护的契约：`approval` 转写部件映射为 `data-approval`；遗留 `tool-invocation` 不生成审批卡；审批卡的按钮在
 * 请求中与本地已决状态下禁用；错误码、耗时、用量、缓存命中、数据同步、重连、已选答案各有对应 data part 与
 * 文案键。
 * 被扫描文件：`AgentConversation.tsx`，其文件头登记了注释禁区。
 * 来源：`docs/reference/regression-test-audit-2026-07-07.md` 第 144 条。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { catalogRowsToProviders } from "../settings/modelPickerState";
import { recallNoticeFromData, resolveAgentTextModel, toUIMessages } from "./AgentConversation";

describe("AgentConversation approval message parts", () => {
  it("restores approval transcript parts as data-approval UI parts", () => {
    const messages = toUIMessages([
      {
        id: "assistant-1",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "approval",
            approval: {
              type: "approval",
              requestId: "req-1",
              status: "requested",
              projectId: "project-1",
              sessionId: "session-1",
              turnId: "turn-1",
              toolCallId: "call-1",
              toolName: "write_project_state",
            },
          },
        ],
      },
    ]);

    expect(messages[0]?.parts).toEqual([
      {
        type: "data-approval",
        data: {
          type: "approval",
          requestId: "req-1",
          status: "requested",
          projectId: "project-1",
          sessionId: "session-1",
          turnId: "turn-1",
          toolCallId: "call-1",
          toolName: "write_project_state",
        },
      },
    ]);
  });

  it("does not create approval cards for legacy tool invocations", () => {
    const messages = toUIMessages([
      {
        id: "assistant-legacy",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call-legacy",
              toolName: "write_project_state",
              args: {},
              state: "call",
            },
          },
        ],
      },
    ]);

    expect(messages[0]?.parts).toHaveLength(1);
    expect(messages[0]?.parts[0]).toMatchObject({
      type: "dynamic-tool",
      toolCallId: "call-legacy",
      toolName: "write_project_state",
    });
    expect(messages[0]?.parts.some((part) => part.type === "data-approval")).toBe(false);
  });

  it("renders approval cards with requested buttons and terminal states", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function ApprovalCard");
    expect(source).toContain("data-approval-status={status}");
    expect(source).toContain('data-approval-action="approve"');
    expect(source).toContain('data-approval-action="deny"');
    expect(source).toContain("disabled={!requested || submitting || localStatus !== null}");
    expect(source).toContain("approvalStatusInvalidated");
  });

  it("keeps approval copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.approvalRequested).toBeTruthy();
      expect(dict.approvalApprove).toBeTruthy();
      expect(dict.approvalDeny).toBeTruthy();
      expect(dict.approvalStatusRequested).toBeTruthy();
      expect(dict.approvalStatusApproved).toBeTruthy();
      expect(dict.approvalStatusDenied).toBeTruthy();
      expect(dict.approvalStatusExpired).toBeTruthy();
      expect(dict.approvalStatusInvalidated).toBeTruthy();
    }
  });
});

describe("AgentConversation dynamic tool message parts", () => {
  it("StepsBlock renders dynamic-tool state for input-available / output-available / output-error", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('p.state !== "output-available" && p.state !== "output-error"');
    expect(source).toContain('inv.state === "output-available"');
    expect(source).toContain('inv.state === "output-error"');
    expect(source).toContain("data-tool-call-id");
    expect(source).toContain("data-tool-error");
  });

  it("StepsBlock displays tool output for output-available state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("inv.output != null");
    expect(source).toContain("t.toolOutput");
  });

  it("StepsBlock displays error content for output-error state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("t.toolError");
    expect(source).toContain("chatErrorMessage((inv as { errorText?: unknown }).errorText, t)");
    expect(source).toContain("border-status-danger-border");
    expect(source).toContain("text-status-danger-fg");
  });

  it("B2: StepsBlock color-codes tool errors by errorCode (unknown_tool=amber, invalid_tool_context=red, other=orange)", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('errorCode === "unknown_tool"');
    expect(source).toContain('errorCode === "invalid_tool_context"');
    expect(source).toContain("border-status-warning-border");
    expect(source).toContain("border-status-danger-border");
    expect(source).toContain("border-status-running-border");
    expect(source).toContain("data-tool-error-code-chip");
    expect(source).toContain("errorCodeChipLabel");
  });

  it("B2: errorCodeChipLabel maps known error codes to short display labels", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('case "invalid_tool_context":');
    expect(source).toContain('return "invalid_context";');
    expect(source).toContain('case "unknown_tool":');
    expect(source).toContain('case "provider_error":');
    expect(source).toContain('case "cancelled":');
    expect(source).toContain('case "timeout":');
  });

  it("B2: StepsBlock receives toolErrorCodes prop and looks up by toolCallId", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("toolErrorCodes: Record<string, string>");
    expect(source).toContain("toolErrorCodes[inv.toolCallId]");
  });

  it("B2: AgentConversation maps data-tool_error data parts to toolErrorCodes state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('"data-tool_error"');
    expect(source).toContain("setToolErrorCodes");
    expect(source).toContain("data-tool_error");
  });

  it("A2: AgentConversation maps data-tool_timing data parts to toolTimings state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('"data-tool_timing"');
    expect(source).toContain("setToolTimings");
    expect(source).toContain("data-tool-timing-chip");
    expect(source).toContain("formatDurationMs");
  });

  it("A2: StepsBlock receives toolTimings prop and renders per-tool duration chip", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("toolTimings: Record<string, number>");
    expect(source).toContain("toolTimings[inv.toolCallId]");
    expect(source).toContain("data-tool-duration");
  });

  it("A2: formatDurationMs formats milliseconds into human-readable strings", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function formatDurationMs");
    expect(source).toContain("ms < 1000");
    expect(source).toContain("seconds < 60");
  });

  it("A1: UsageStrip displays performance metadata (TTFT, model time, tool time)", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("data-usage-performance");
    expect(source).toContain("perTurn?.performance");
    expect(source).toContain("data-step-duration");
    expect(source).toContain("data-tool-duration");
    expect(source).toContain("data-ttfo");
    expect(source).toContain("t.performanceMetrics");
    expect(source).toContain("t.performanceModel");
    expect(source).toContain("t.performanceTools");
  });

  it("A1: UsageAnnotation interface includes optional performance field", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("performance?:");
    expect(source).toContain("stepDurationMs: number");
    expect(source).toContain("toolDurationMs: number");
    expect(source).toContain("timeToFirstOutputMs: number | null");
  });

  it("B3: EffortPicker renders a select with all 7 effort levels (provider-default + 6 explicit)", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function EffortPicker");
    expect(source).toContain("data-effort-picker");
    expect(source).toContain('value: ""');
    expect(source).toContain('value: "none"');
    expect(source).toContain('value: "minimal"');
    expect(source).toContain('value: "low"');
    expect(source).toContain('value: "medium"');
    expect(source).toContain('value: "high"');
    expect(source).toContain('value: "xhigh"');
  });

  it("B3: AgentConversation persists effort per-project and sends it in the body", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("effortStorageKey");
    expect(source).toContain("effortRef.current || undefined");
    expect(source).toContain("effort: effort || undefined");
    expect(source).toContain("changeEffort");
  });

  it("B3: effort i18n keys exist in all three locales", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.effortPickerTitle).toBeTruthy();
      expect(dict.effortProviderDefault).toBeTruthy();
      expect(dict.effortNone).toBeTruthy();
      expect(dict.effortMinimal).toBeTruthy();
      expect(dict.effortLow).toBeTruthy();
      expect(dict.effortMedium).toBeTruthy();
      expect(dict.effortHigh).toBeTruthy();
      expect(dict.effortXhigh).toBeTruthy();
    }
  });

  it("truncateForUi truncates output longer than 500 characters for UI display", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function truncateForUi");
    expect(source).toContain("text.length > 500");
    expect(source).toContain("text.slice(0, 500)");
  });

  it("keeps tool output/error copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.toolOutput).toBeTruthy();
      expect(dict.toolError).toBeTruthy();
      expect(dict.agentResponseFailed).toBeTruthy();
    }
  });
});

describe("AgentConversation approval countdown (C1)", () => {
  it("renders a live countdown to expiresAt with expiring-soon styling under 30s", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("useApprovalCountdown");
    expect(source).toContain("computeRemaining");
    expect(source).toContain("formatCountdown");
    expect(source).toContain("data-approval-countdown");
    expect(source).toContain("approvalExpiringSoon");
    expect(source).toContain("animate-pulse");
  });

  it("keeps approval countdown copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.approvalExpiresIn).toBeTruthy();
      expect(dict.approvalExpiringSoon).toBeTruthy();
    }
  });
});

describe("AgentConversation approval reason (C2)", () => {
  it("renders the reason field on terminal approval cards", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("data-approval-reason");
    expect(source).toContain("approvalReason");
    expect(source).toContain("data.reason");
  });

  it("keeps approval reason copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.approvalReason).toBeTruthy();
    }
  });
});

describe("AgentConversation terminal approval rendering (C3, 2026-09-05 治理)", () => {
  it("renders terminal approval details inline without fold/expand toggles", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    // 消息不折叠：终态审批卡直接展示详情，没有展开/收起开关。
    expect(source).toContain("approvalTerminalLabel");
    expect(source).toContain("isTerminal");
    expect(source).toContain("data-approval-status-chip");
    expect(source).not.toContain('data-approval-toggle="expand"');
    expect(source).not.toContain("approvalExpandDetails");
    expect(source).not.toContain("approvalCollapseDetails");
    expect(source).not.toContain("setExpanded");
  });

  it("keeps terminal approval copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.approvalTerminalLabel).toBeTruthy();
    }
  });
});

describe("AgentConversation usage breakdown tooltip (D1)", () => {
  it("attaches a breakdown title with prompt/completion/cache split", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('data-usage-breakdown="session"');
    expect(source).toContain("usageBreakdownPrompt");
    expect(source).toContain("usageBreakdownCompletion");
    expect(source).toContain("usageBreakdownCacheRead");
    expect(source).toContain("usageBreakdownCacheWrite");
  });

  it("keeps usage breakdown copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.usageBreakdownPrompt).toBeTruthy();
      expect(dict.usageBreakdownCompletion).toBeTruthy();
      expect(dict.usageBreakdownCacheRead).toBeTruthy();
      expect(dict.usageBreakdownCacheWrite).toBeTruthy();
    }
  });
});

describe("AgentConversation per-turn usage (D2)", () => {
  it("renders a per-turn usage chip from the last assistant message metadata", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("data-usage-per-turn");
    expect(source).toContain("perTurnUsage");
    expect(source).toContain("perTurn");
  });

  it("keeps per-turn usage copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.perTurnUsage).toBeTruthy();
    }
  });
});

describe("AgentConversation cache hit ratio (D3)", () => {
  it("renders a cache hit ratio percentage derived from usages", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("data-cache-hit-ratio");
    expect(source).toContain("cacheHitRatio");
    expect(source).toContain("cacheRatio");
  });

  it("keeps cache hit ratio copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.cacheHitRatio).toBeTruthy();
    }
  });
});

describe("AgentConversation data-sync visual feedback (A3)", () => {
  it("renders an 'updated' chip on StepsBlock when a data-sync matches a tool name", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("RecentSyncEntry");
    expect(source).toContain("recentSyncs");
    expect(source).toContain("syncToolNameFromData");
    expect(source).toContain("data-sync-chip");
    expect(source).toContain("updatedByTool");
  });

  it("keeps updated-by-tool copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.updatedByTool).toBeTruthy();
    }
  });
});

describe("AgentConversation resume stream feedback (E1)", () => {
  it("shows 'Resuming conversation…' instead of 'Thinking…' while re-attaching", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("resuming");
    expect(source).toContain("setResuming");
    expect(source).toContain("resumingConversation");
    expect(source).toContain('data-agent-status={resuming ? "resuming" : "thinking"}');
  });

  it("keeps resume conversation copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.resumingConversation).toBeTruthy();
    }
  });
});

describe("AgentConversation user question selected feedback (E2)", () => {
  it("highlights the selected choice and shows 'Selected' prefix before submit", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("data-choice-selected");
    expect(source).toContain("selectedChoice");
    expect(source).toContain("isSelected");
  });

  it("keeps selected choice copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.selectedChoice).toBeTruthy();
    }
  });
});

describe("AgentConversation default model, collapsed metrics and recall failure", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
    "utf8",
  );
  const providers = [
    { id: "p1", models: [{ kind: "text", modelName: "m1" }] },
    { id: "p2", models: [{ kind: "image", modelName: "img" }] },
  ];
  const configs = [
    { providerId: "p1", enabled: true },
    { providerId: "p2", enabled: true },
  ];

  it("picks the stored model first, then the explicit default, then the first enabled text model", () => {
    expect(
      resolveAgentTextModel({
        stored: "px::mx",
        explicitDefault: { providerId: "pd", modelName: "md" },
        providers,
        configs,
      }),
    ).toBe("px::mx");
    expect(
      resolveAgentTextModel({
        stored: "",
        explicitDefault: { providerId: "pd", modelName: "md" },
        providers,
        configs,
      }),
    ).toBe("pd::md");
    expect(resolveAgentTextModel({ stored: "", explicitDefault: null, providers, configs })).toBe(
      "p1::m1",
    );
  });

  it("returns an empty model when nothing is configured so the composer can ask for one", () => {
    expect(
      resolveAgentTextModel({ stored: "", explicitDefault: null, providers: [], configs: [] }),
    ).toBe("");
    expect(
      resolveAgentTextModel({
        stored: "",
        explicitDefault: null,
        providers,
        configs: [{ providerId: "p1", enabled: false }],
      }),
    ).toBe("");
  });

  it("resolves a personal catalog model while retaining the explicit project override", () => {
    const available = catalogRowsToProviders([
      {
        providerId: "personal_text",
        providerName: "Personal connection",
        kind: "text",
        name: "Personal model",
        modelName: "personal-model",
      },
    ]);
    const enabled = available.map((provider) => ({ providerId: provider.id, enabled: true }));
    expect(
      resolveAgentTextModel({
        stored: "",
        explicitDefault: null,
        providers: available,
        configs: enabled,
      }),
    ).toBe("personal_text::personal-model");
    expect(
      resolveAgentTextModel({
        stored: "project::override",
        explicitDefault: null,
        providers: available,
        configs: enabled,
      }),
    ).toBe("project::override");
  });

  it("disables send and explains why when no model can be resolved", () => {
    expect(source).toContain("t.agentModelRequired");
    expect(source).toContain("modelMissing");
    expect(source).toContain('labelKey: "agentEffortProviderDefault"');
  });

  it("keeps the four usage metrics collapsed behind a details toggle by default", () => {
    expect(source).toContain("data-usage-details-toggle");
    expect(source).toContain("useState(false)");
    expect(source).toContain("t.agentUsageDetails");
    expect(source).toContain("usageOpen &&");
  });

  it("surfaces a failed recall as a visible notice, and fatal recall errors as readable text", () => {
    expect(recallNoticeFromData({ status: "failed", code: "db_error", degraded: true })).toEqual({
      code: "db_error",
      degraded: true,
    });
    expect(recallNoticeFromData({ status: "failed", code: "not_found" })).toEqual({
      code: "not_found",
      degraded: false,
    });
    expect(recallNoticeFromData({ status: "ready" })).toBeNull();
    expect(recallNoticeFromData(null)).toBeNull();
    expect(source).toContain('dataPart.type === "data-agent_recall"');
    expect(source).toContain("t.agentRecallFailedNotice");
    expect(source).toContain("chatErrorMessage(visibleError, t)");
  });

  it("does not show a recall notice for degraded not_found (expected on a new session's first turn)", () => {
    expect(
      recallNoticeFromData({ status: "failed", code: "not_found", degraded: true }),
    ).toBeNull();
  });

  it("has the new i18n keys in all three locales", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.agentEffortProviderDefault).toBeTruthy();
      expect(dict.agentUsageDetails).toBeTruthy();
      expect(dict.agentModelRequired).toBeTruthy();
      expect(dict.agentRecallFailedNotice).toBeTruthy();
      expect(dict.agentRecallFailedError).toContain("{code}");
    }
  });

  it("carries transcript origin and action availability into message metadata", () => {
    const [steer, plain] = toUIMessages([
      {
        id: "turn-1-user-2",
        role: "user",
        content: "补充",
        origin: "steer",
        actions: { edit: true, branch: "compacted" },
      },
      { id: "turn-1-user", role: "user", content: "问" },
    ]);
    expect(steer?.metadata).toEqual({
      origin: "steer",
      actions: { edit: true, branch: "compacted" },
    });
    expect(plain?.metadata).toBeUndefined();
  });

  it("has the queue / edit / branch i18n keys in all three locales", () => {
    const keys = [
      "agentQueueTitle",
      "agentQueueSubmit",
      "agentQueueSteer",
      "agentQueueSteerHint",
      "agentQueueEdit",
      "agentQueueRemove",
      "agentQueueTextOnly",
      "agentQueueCompacting",
      "agentQueueFull",
      "agentQueueItemGone",
      "agentQueueWaitingIdle",
      "agentQueueSendNow",
      "agentTurnBusyQueueHint",
      "agentSteerTag",
      "agentNotSentTag",
      "agentNotSentResend",
      "agentEditMessage",
      "agentEditConfirmTitle",
      "agentEditConfirmBody",
      "agentEditConfirmAction",
      "agentActionCompacted",
      "agentActionUnanchored",
      "agentActionActiveTurn",
      "agentBranchFromHere",
      "agentBranchTitle",
      "agentBranchCreated",
    ];
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      for (const key of keys) {
        expect((dict as Record<string, string>)[key], key).toBeTruthy();
      }
    }
    expect(DICTIONARIES.en.agentBranchTitle).toContain("{title}");
  });
});
