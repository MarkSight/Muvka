import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it, vi } from "vitest";
import { diagnosticCodeText, diagnosticReasonText } from "./diagnosticCodeText";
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

describe("产品级失败码端到端白话（2026-10-12）", () => {
  // 形态与生产一致：`api()` 把服务端响应体的 `error` 字段原样抛成 message；
  // 任务行的失败原因是 `[code] 原文` 或裸码（见 packages/tasks/src/center.ts 的 taskFailureReason）。
  const SUBMISSION_CODES = [
    "content_exists",
    "clip_plan_skeleton_required",
    // 旧名保留为别名：历史任务行里存的是它，不能因为改名就退化成通用文案。
    "world_bible_required",
    "story_skeleton_required",
    "adaptation_strategy_required",
    "episode_script_required",
    "shooting_plan_required",
    "episode_assets_required",
    "episode_not_found",
    "project_brief_required",
    "invalid_creative_document_task",
    "invalid_input",
    "not_found",
    "skill_route_miss",
    "skill_route_ambiguous",
    "skill_route_skill_unknown",
    "skill_route_skill_disabled",
  ] as const;
  const TASK_REASON_CODES = [
    "generated_content_missing",
    "story_source_required",
    "skeleton_stage_dependency_missing",
    "skeleton_source_changed",
    "skeleton_content_changed",
    "skeleton_episode_sources_invalid",
  ] as const;
  const LOCALES = ["en", "zh", "ja"] as const;

  it.each(LOCALES)("%s：入队前 409 / 404 的提交失败出白话，不是通用「生成失败」", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of SUBMISSION_CODES) {
      const text = taskSubmissionErrorMessage(new Error(code), t);
      expect(text, code).toBe(diagnosticCodeText(code, t));
      expect(text, code).not.toBe(t.mediaGenerationFailed);
      expect(text, code).not.toContain(code);
    }
  });

  it.each(LOCALES)("%s：任务行的失败原因出白话，方括号与原文不进文案", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of TASK_REASON_CODES) {
      const text = diagnosticReasonText(`[${code}] internal detail`, t, { locale });
      expect(text, code).toBe(diagnosticCodeText(code, t));
      expect(text, code).not.toContain(code);
      expect(text, code).not.toContain("[");
    }
  });

  it("同一个码只有一条文案：批失败与抛错两条通道同源", () => {
    const t = DICTIONARIES.zh;
    for (const code of [...SUBMISSION_CODES, ...TASK_REASON_CODES]) {
      expect(taskSubmissionErrorMessage(new Error(code), t), code).toBe(
        failureMessage({ code, message: code }, t),
      );
    }
  });

  it("invalid_input 收敛到注册表后不抢更长的码：invalid_input_version_missing 仍走旧分支", () => {
    // 注册表按词边界命中；`invalid_input` 后面跟 `_` 不算命中，所以更长的码继续落回 include 分支。
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      expect(taskSubmissionErrorMessage(new Error("invalid_input"), t), locale).toBe(
        t.errInvalidInput,
      );
      expect(
        taskSubmissionErrorMessage(new Error("invalid_input_version_missing"), t),
        locale,
      ).toBe(t.errInputVersionUnavailable);
    }
  });

  it("旧行为不变：未登记码与机器码仍回退通用文案，不露原码", () => {
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      expect(taskSubmissionErrorMessage(new Error("mystery_code"), t), locale).toBe(
        t.mediaGenerationFailed,
      );
      expect(taskSubmissionErrorMessage(new Error("some_unknown_thing"), t), locale).not.toContain(
        "some_unknown_thing",
      );
      // 省略 t 的旧形状仍回落原文链，不被本批改动影响。
      expect(failureMessage({ code: "mystery_code" })).toBe("mystery_code");
    }
  });

  it("内容已存在 / 项目简介缺失 / 请求非法三个码复用既有词条，不出现第二份文案", () => {
    const t = DICTIONARIES.zh;
    expect(taskSubmissionErrorMessage(new Error("content_exists"), t)).toBe(t.contentAlreadyExists);
    expect(taskSubmissionErrorMessage(new Error("project_brief_required"), t)).toBe(
      t.projectBriefRequired,
    );
    expect(taskSubmissionErrorMessage(new Error("invalid_input"), t)).toBe(t.errInvalidInput);
  });
});
