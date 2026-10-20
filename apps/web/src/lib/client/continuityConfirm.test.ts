import type { TaskSubmissionFailure } from "@/lib/client/taskSubmission";
/**
 * 生成提交的连贯性确认编排（`lib/client/continuityConfirm.ts`）的单元测试。
 *
 * 为什么用纯函数 + 桩：编排本身不读网络、不碰 React，四个分支（无需确认 / 确认后重提 / 取消 /
 * 重提仍失败）用桩比挂载页面更直接，也才能把「只重提一次」「按分集写确认记忆」这两条不变量钉住。
 * 守护的契约：分集 id 只取自失败项 `details.episodeId`；只在确有 `continuity_confirmation_required`
 * 且用户确认时才重提，且只重提一次；失败项没有 `episodeId`（项目级资产生成的常态）也照常弹框重提，
 * 只是不写确认记忆。
 * 回归来源：docs/fixlog/2026-10-09-资产生成入口连贯性确认接线.md（资产生成入口原先没有确认流程，
 * 只会把 409 的码显示成一句错误文案，生成永远发不出去）。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: mocks.api }));

import {
  type ContinuityConfirmText,
  acknowledgeEpisodeContinuity,
  continuityConfirmationEpisodeIds,
  continuityConfirmationText,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";

const TEXT = {
  message: "check the continuity warnings",
  confirmLabel: "Confirm and generate",
  dictionary: DICTIONARIES.en,
};

/** 一条「需要连贯性确认」的失败项；准入结果把分集 id 放在 `details.episodeId`。 */
function needsConfirmation(episodeId: string): TaskSubmissionFailure {
  return { code: "continuity_confirmation_required", details: { episodeId } };
}

describe("continuityConfirmationEpisodeIds", () => {
  it("只认需要确认的码，分集 id 去重后排序", () => {
    expect(
      continuityConfirmationEpisodeIds([
        needsConfirmation("episode-b"),
        { code: "continuity_blocked", details: { episodeId: "episode-x" } },
        needsConfirmation("episode-a"),
        needsConfirmation("episode-b"),
      ]),
    ).toEqual(["episode-a", "episode-b"]);
  });

  it("失败项缺 details.episodeId 时跳过，不猜分集", () => {
    expect(
      continuityConfirmationEpisodeIds([
        { code: "continuity_confirmation_required" },
        { code: "continuity_confirmation_required", details: { episodeId: "  " } },
        { code: "continuity_confirmation_required", details: { episodeId: 42 } },
      ]),
    ).toEqual([]);
  });
});

describe("submitWithContinuityConfirmation", () => {
  beforeEach(() => mocks.api.mockReset().mockResolvedValue({}));

  it("没有需要确认的失败项时只提交一次，不弹框", async () => {
    const submit = vi.fn().mockResolvedValue([{ code: "continuity_blocked" }]);
    const confirm = vi.fn(async (_text: ContinuityConfirmText) => true);
    const acknowledge = vi.fn();

    await expect(
      submitWithContinuityConfirmation(submit, confirm, TEXT, acknowledge),
    ).resolves.toEqual({ failures: [{ code: "continuity_blocked" }], retried: false });
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("确认后带 confirmed:true 重提一次，并按分集写确认记忆", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce([needsConfirmation("episode-b"), needsConfirmation("episode-a")])
      .mockResolvedValueOnce([]);
    const confirm = vi.fn(async (_text: ContinuityConfirmText) => true);
    const acknowledge = vi.fn();

    await expect(
      submitWithContinuityConfirmation(submit, confirm, TEXT, acknowledge),
    ).resolves.toEqual({ failures: [], retried: true });
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ confirmLabel: TEXT.confirmLabel }),
    );
    expect(submit).toHaveBeenNthCalledWith(1, false);
    expect(submit).toHaveBeenNthCalledWith(2, true);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(acknowledge.mock.calls).toEqual([["episode-a"], ["episode-b"]]);
  });

  it("失败项没有 episodeId（项目级资产生成）也弹框并重提，但不写确认记忆", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce([
        { code: "continuity_confirmation_required", details: { episodeId: null } },
      ])
      .mockResolvedValueOnce([]);
    const confirm = vi.fn(async (_text: ContinuityConfirmText) => true);
    const acknowledge = vi.fn();

    await expect(
      submitWithContinuityConfirmation(submit, confirm, TEXT, acknowledge),
    ).resolves.toEqual({ failures: [], retried: true });
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ confirmLabel: TEXT.confirmLabel }),
    );
    expect(submit).toHaveBeenNthCalledWith(1, false);
    expect(submit).toHaveBeenNthCalledWith(2, true);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("用户取消时不重提，保留首次失败", async () => {
    const submit = vi.fn().mockResolvedValue([needsConfirmation("episode-a")]);
    const confirm = vi.fn(async () => false);
    const acknowledge = vi.fn();

    await expect(
      submitWithContinuityConfirmation(submit, confirm, TEXT, acknowledge),
    ).resolves.toEqual({ failures: [needsConfirmation("episode-a")], retried: false });
    expect(submit).toHaveBeenCalledOnce();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("重提仍失败时如实返回重提结果，不循环重提", async () => {
    const submit = vi
      .fn()
      .mockResolvedValueOnce([needsConfirmation("episode-a")])
      .mockResolvedValueOnce([{ code: "continuity_blocked" }]);
    const confirm = vi.fn(async (_text: ContinuityConfirmText) => true);
    const acknowledge = vi.fn();

    await expect(
      submitWithContinuityConfirmation(submit, confirm, TEXT, acknowledge),
    ).resolves.toEqual({ failures: [{ code: "continuity_blocked" }], retried: true });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(acknowledge).toHaveBeenCalledOnce();
  });
});

describe("acknowledgeEpisodeContinuity", () => {
  it("按分集 POST 确认端点", async () => {
    mocks.api.mockResolvedValue({});
    await acknowledgeEpisodeContinuity("project-a", "episode-a");
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/projects/project-a/episodes/episode-a/continuity/ack",
      { method: "POST" },
    );
  });

  it("写确认记忆失败被吞掉，不打断调用方的重提", async () => {
    mocks.api.mockRejectedValue(new Error("boom"));
    await expect(acknowledgeEpisodeContinuity("project-a", "episode-a")).resolves.toBeUndefined();
  });
});

// 回归：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。
describe("regression: 弹框说明具体警告（2026-10-20）", () => {
  it.each(["en", "zh", "ja"] as const)(
    "%s 显示全部本地化原因及资产名，不暴露机器码",
    async (locale) => {
      const t = DICTIONARIES[locale];
      const submit = vi
        .fn()
        .mockResolvedValueOnce([
          {
            code: "continuity_confirmation_required",
            name: "Alice",
            details: {
              confirmationWarnings: [
                {
                  code: "unverifiable_legacy",
                  details: { identityPolicyFailure: "visual_spec_unavailable" },
                },
                { code: "continuity_clothing_unverifiable" },
                { code: "continuity_weather_unverifiable" },
              ],
            },
          },
        ])
        .mockResolvedValueOnce([]);
      const confirm = vi.fn(async (_text: ContinuityConfirmText) => true);
      await submitWithContinuityConfirmation(
        submit,
        confirm,
        {
          message: t.continuityConfirmBody,
          confirmLabel: t.continuityConfirmGenerate,
          dictionary: t,
        },
        vi.fn(),
      );
      const message = confirm.mock.calls[0]?.[0]?.message;
      expect(message).toContain("Alice");
      expect(message).toContain(t.diagnosticCode_visual_spec_unavailable);
      expect(message).toContain(t.ui_continuity_clothing_unverifiable);
      expect(message).toContain(t.ui_continuity_weather_unverifiable);
      expect(message).not.toContain("unverifiable_legacy");
      expect(message).not.toContain("visual_spec_unavailable");
    },
  );
});

it("轨道嵌套 admission 展示无法检查的原因，不误称检查发现冲突", () => {
  const t = DICTIONARIES.zh;
  const result = continuityConfirmationText(
    [
      {
        code: "continuity_confirmation_required",
        admission: {
          details: {
            confirmationWarnings: [
              { code: "visual_gate_confirmation_required", details: { gateStatus: "unavailable" } },
            ],
          },
        },
      },
    ],
    { ...TEXT, dictionary: t },
  );
  expect(result.message).toContain(t.continuityConfirmGateUnavailable);
  expect(result.message).not.toContain(t.continuityConfirmGateWarning);
});

it.each(["en", "zh", "ja"] as const)("%s 身份替换与基准变化展示具体原因", (locale) => {
  const t = DICTIONARIES[locale];
  const result = continuityConfirmationText(
    [
      {
        code: "continuity_confirmation_required",
        details: {
          confirmationWarnings: [
            {
              code: "visual_gate_confirmation_required",
              details: { identityPolicyFailure: "replace_confirmation_required" },
            },
            {
              code: "visual_gate_confirmation_required",
              details: { identityPolicyFailure: "selected_candidate_changed" },
            },
          ],
        },
      },
    ],
    { message: t.continuityConfirmBody, confirmLabel: t.continuityConfirmGenerate, dictionary: t },
  );
  expect(result.message).toContain(t.continuityError_replace_confirmation_required);
  expect(result.message).toContain(t.continuityError_selected_candidate_changed);
  expect(result.message).not.toContain(t.uiContinuityUnknown);
});
