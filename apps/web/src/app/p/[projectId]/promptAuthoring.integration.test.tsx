import { PromptEnhancePanel } from "@/components/PromptEnhancePanel";
import { listHistory, pushHistory } from "@/lib/client/genBarHistory";
import {
  DEFAULT_CANDIDATE_COUNT,
  readGenerationBarMemory,
  writeGenerationBarMemory,
} from "@/lib/client/generationBarState";
import { applyNegativePrompt, reviewSliceView } from "@/lib/client/usePromptEnhancement";
import { splitNegativeSegment } from "@markartland/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E06-F03-003：提示词增强闭环的组件级集成。
 *
 * 把「候选流 → 状态机 → 负面提示词折叠 → 写回文本」与「成功后记忆/历史持久化」
 * 两个链路过它们的导出接缝组合起来断言（不真实调用 provider，不挂真实 DOM）。
 * 渲染侧用 renderToStaticMarkup + mock usePromptEnhancement，验证面板组合面。
 */

// 面板内部 usePromptEnhancement 需要 react-query；mock 成可控状态，纯函数保持真实。
const enhanceMock = vi.hoisted(() => ({
  usePromptEnhancement: vi.fn(),
}));
vi.mock("@/lib/client/usePromptEnhancement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/usePromptEnhancement")>();
  return { ...actual, usePromptEnhancement: enhanceMock.usePromptEnhancement };
});

function stubLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  } as unknown as Window & typeof globalThis;
  return store;
}

describe("E06 候选流 → 状态机（D-005/D-006）", () => {
  it("done 切片 → ready，携带候选文本", () => {
    expect(reviewSliceView({ status: "done", text: "新候选" })).toEqual({
      status: "ready",
      after: "新候选",
      error: null,
    });
  });

  it("error 切片 → error，保留原因；缺省原因给通用占位", () => {
    expect(reviewSliceView({ status: "error", text: "", error: "audit_blocked" })).toEqual({
      status: "error",
      after: "",
      error: "audit_blocked",
    });
    expect(reviewSliceView({ status: "error", text: "" })).toEqual({
      status: "error",
      after: "",
      error: "generation_failed",
    });
  });

  it("generating 切片（首个 token 前）→ generating", () => {
    expect(reviewSliceView({ status: "generating", text: "" })).toEqual({
      status: "generating",
      after: "",
      error: null,
    });
  });

  it("无切片 → null（空闲不驱动状态机）", () => {
    expect(reviewSliceView(null)).toBeNull();
  });
});

describe("E06 负面提示词折叠写回（D-009/D-020）", () => {
  it("accept 前折叠：applyNegativePrompt 后的文本可逆切回 {main, negative}", () => {
    const candidate = "少女在雨中奔跑，镜头跟随。";
    const negative = "不要模糊，不要低质量";
    const committed = applyNegativePrompt(candidate, negative);
    expect(splitNegativeSegment(committed)).toEqual({ main: candidate, negative });
  });

  it("空负面提示词不改写候选文本", () => {
    expect(applyNegativePrompt("纯文本", "   ")).toBe("纯文本");
    expect(applyNegativePrompt("纯文本", "")).toBe("纯文本");
  });

  it("写回文本即候选本体：无负面段时 split 原样返回", () => {
    const committed = applyNegativePrompt("候选本身", "");
    expect(splitNegativeSegment(committed).main).toBe("候选本身");
  });
});

describe("E06 成功后的记忆与历史持久化（D-002/D-014/D-015）", () => {
  beforeEach(stubLocalStorage);

  it("writeGenerationBarMemory + pushHistory 在 accept 成功后落盘（按目标隔离）", () => {
    writeGenerationBarMemory("prj_1", "video_track", {
      aspect: "9:16",
      durationOrCount: 8,
      modelRef: "vidu::ViduQ3-pro",
      candidateCount: 4,
      enhanceMode: "on",
      negativePromptEnabled: true,
    });
    pushHistory("prj_1", "video_track", "最终写回文本");

    expect(readGenerationBarMemory("prj_1", "video_track")).toMatchObject({
      aspect: "9:16",
      durationOrCount: 8,
      modelRef: "vidu::ViduQ3-pro",
      enhanceMode: "on",
      negativePromptEnabled: true,
    });
    expect(listHistory("prj_1", "video_track")).toEqual(["最终写回文本"]);
    // 默认值域：candidateCount 未单独写则为默认 4
    expect(readGenerationBarMemory("prj_1", "video_track").candidateCount).toBe(
      DEFAULT_CANDIDATE_COUNT,
    );
  });

  it("不同 targetKind 记忆互不污染", () => {
    writeGenerationBarMemory("prj_1", "video_track", {
      aspect: "9:16",
      durationOrCount: 8,
      modelRef: "vidu::ViduQ3-pro",
      candidateCount: 4,
      enhanceMode: "on",
      negativePromptEnabled: false,
    });
    expect(readGenerationBarMemory("prj_1", "asset").aspect).toBeNull();
  });
});

describe("E06 PromptEnhancePanel 面板组合面", () => {
  const baseProps = {
    projectId: "prj_1",
    target: { kind: "video_track" as const, id: "trk_1" },
    value: "既有提示词",
    models: [{ ref: "vidu::ViduQ3-pro", name: "Vidu Q3 Pro" }],
    defaultModelRef: "vidu::ViduQ3-pro",
    capabilities: {
      supportsNegativePrompt: true,
      promptLanguage: "auto" as const,
      referenceStrengthSupported: false,
    },
    commitPrompt: async () => {},
    invalidateKeys: [["episode-tracks", "prj_1", "sep_1"]],
  };

  beforeEach(() => {
    enhanceMock.usePromptEnhancement.mockReset();
  });

  it("ready 状态渲染生成条 + 并排 diff（接受/保留按钮齐全）", () => {
    enhanceMock.usePromptEnhancement.mockReturnValue({
      status: "ready",
      after: "新候选",
      error: null,
      beforeSnapshot: "既有提示词",
      submit: () => {},
      submitPending: false,
      accept: () => {},
      discard: () => {},
    });
    const html = renderToStaticMarkup(<PromptEnhancePanel {...baseProps} />);
    expect(html).toContain("Enhance");
    // diff 区：接受全部 / 保留全部 / 逐段行 / 确认接受 + 候选文本
    expect(html).toContain("Accept all");
    expect(html).toContain("Keep all");
    expect(html).toContain("Per segment 1");
    expect(html).toContain("新候选");
  });

  it("generating 状态渲染生成中预览（增强标签 + 候选文本）", () => {
    enhanceMock.usePromptEnhancement.mockReturnValue({
      status: "generating",
      after: "正在流式…",
      error: null,
      beforeSnapshot: "",
      submit: () => {},
      submitPending: false,
      accept: () => {},
      discard: () => {},
    });
    const html = renderToStaticMarkup(<PromptEnhancePanel {...baseProps} />);
    expect(html).toContain("正在流式…");
  });

  it("error 状态渲染错误信息", () => {
    enhanceMock.usePromptEnhancement.mockReturnValue({
      status: "error",
      after: "",
      error: "audit_blocked",
      beforeSnapshot: "",
      submit: () => {},
      submitPending: false,
      accept: () => {},
      discard: () => {},
    });
    const html = renderToStaticMarkup(<PromptEnhancePanel {...baseProps} />);
    expect(html).toContain("audit_blocked");
  });
});
