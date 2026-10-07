import { describe, expect, it, vi } from "vitest";
import {
  failureMessage,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "./taskSubmission";

describe("task submission owner", () => {
  it("summarizes created, reused, deduped and failures", () => {
    expect(
      summarizeTaskSubmission({
        taskIds: ["a", "b"],
        createdTaskIds: ["a"],
        reusedTaskIds: ["b"],
        deduped: true,
        failures: [{ targetId: "track-1", code: "prompt_failed" }],
      }),
    ).toEqual({
      taskCount: 2,
      createdCount: 1,
      reusedCount: 1,
      deduped: true,
      failures: [{ targetId: "track-1", code: "prompt_failed" }],
      hasFailures: true,
    });
  });

  it("invalidates tasks and caller-owned query keys", () => {
    const queryClient = { invalidateQueries: vi.fn() };
    invalidateTaskSubmissionQueries(queryClient as never, "p1", [["assets", "p1"]]);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["tasks", "p1"] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["assets", "p1"] });
  });

  it("maps common submission errors to visible messages", () => {
    const t = {
      errModelNotConfigured: "Model is not configured for this operation.",
      errModelConnectionUnavailable:
        "The connection for the selected model is disabled or deleted.",
      errInvalidInput: "The request is missing required input.",
      errNetwork: "Network error. Please retry.",
      operationFailed: "Operation failed.",
    } as never;
    expect(taskSubmissionErrorMessage(new Error("model_not_configured"), t)).toContain(
      "Model is not configured",
    );
    // 提交前预检的 409（chapters/extract）：连接停用给可行动文案，不落原文兜底。
    expect(taskSubmissionErrorMessage(new Error("model_connection_unavailable"), t)).toContain(
      "disabled or deleted",
    );
    expect(taskSubmissionErrorMessage(new Error("invalid_input"), t)).toContain(
      "missing required input",
    );
    // api() 的网络失败契约是稳定码 network_unreachable（api.ts:55），不再是浏览器原文。
    expect(taskSubmissionErrorMessage(new Error("network_unreachable"), t)).toContain(
      "Network error",
    );
  });

  it.each([
    ["continuity_blocked", "errContinuityBlocked"],
    ["continuity_confirmation_required", "errContinuityRequiresConfirmation"],
    ["continuity_unavailable", "errContinuityUnavailable"],
  ] as const)("maps stable continuity code %s for thrown and batch failures", (code, key) => {
    const t = {
      errContinuityBlocked: "blocked-localized",
      errContinuityRequiresConfirmation: "confirmation-localized",
      errContinuityUnavailable: "unavailable-localized",
    } as never;
    expect(taskSubmissionErrorMessage(new Error(code), t)).toBe((t as Record<string, string>)[key]);
    expect(failureMessage({ code }, t)).toBe((t as Record<string, string>)[key]);
  });

  // 派生客户端（generationDeriveClient）与模板派生路由抛出的 owner 失败码都要落到字典文案，
  // 不再把稳定码原样露给用户；码表逐一核对过三个 derive 路由，不臆造。
  it.each([
    ["source_not_found", "errSourceNotFound"],
    ["invalid_relation", "errInvalidRelation"],
    ["invalid_transition", "errInvalidTransition"],
    ["invalid_recipe", "errInvalidRecipe"],
    ["capability_conflict", "errCapabilityConflict"],
    ["workflow_missing", "errWorkflowMissing"],
    ["idempotency_conflict", "errIdempotencyConflict"],
    ["input_version_missing", "errInputVersionUnavailable"],
    ["input_version_forbidden", "errInputVersionUnavailable"],
    ["source_media_missing", "errSourceMediaMissing"],
  ] as const)("maps derive owner failure code %s", (code, key) => {
    const t = {
      errSourceNotFound: "source-not-found-localized",
      errInvalidRelation: "invalid-relation-localized",
      errInvalidTransition: "invalid-transition-localized",
      errInvalidRecipe: "invalid-recipe-localized",
      errCapabilityConflict: "capability-conflict-localized",
      errWorkflowMissing: "workflow-missing-localized",
      errIdempotencyConflict: "idempotency-conflict-localized",
      errInputVersionUnavailable: "input-version-localized",
      errSourceMediaMissing: "source-media-localized",
    } as never;
    expect(taskSubmissionErrorMessage(new Error(code), t)).toBe((t as Record<string, string>)[key]);
  });

  it("formats batch failures without exposing empty objects", () => {
    const t = { operationFailed: "Operation failed." } as never;
    expect(failureMessage({ targetId: "track-1", code: "prompt_failed" })).toBe("prompt_failed");
    // 有字典上下文时空失败回落三语兜底，不再显示英文 "Failed" 字面量（规范 §5）。
    expect(failureMessage({}, t)).toBe("Operation failed.");
    // 省略 t 的旧形状仅供既有兼容测试，仍回落原文链。
    expect(failureMessage({})).toBe("Failed");
  });
});
