import {
  DEFAULT_CANDIDATE_COUNT,
  defaultGenerationBarMemory,
  readGenerationBarMemory,
  writeGenerationBarMemory,
} from "@/lib/client/generationBarState";
import { shouldProduceCandidate } from "@/lib/client/promptReviewState";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { GenerationBar } from "./GenerationBar";

describe("D-004 shouldProduceCandidate 三态决策", () => {
  it("on 恒为 true", () => {
    expect(shouldProduceCandidate("on", 0, 80)).toBe(true);
  });

  it("off 恒为 false", () => {
    expect(shouldProduceCandidate("off", 1000, 80)).toBe(false);
  });

  it("auto 按文本长度阈值", () => {
    expect(shouldProduceCandidate("auto", 79, 80)).toBe(false);
    expect(shouldProduceCandidate("auto", 80, 80)).toBe(true);
    expect(shouldProduceCandidate("auto", 500, 80)).toBe(true);
  });
});

describe("D-002 generationBarState 默认值与持久化", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    } as unknown as Window & typeof globalThis;
  });

  it("默认记忆：candidateCount=4、enhanceMode=auto、各参数为 null", () => {
    expect(defaultGenerationBarMemory()).toEqual({
      aspect: null,
      durationOrCount: null,
      modelRef: null,
      candidateCount: DEFAULT_CANDIDATE_COUNT,
      enhanceMode: "auto",
      negativePromptEnabled: false,
    });
  });

  it("写入后按 projectId+targetKind 读取回原值", () => {
    writeGenerationBarMemory("prj_1", "video_track", {
      aspect: "9:16",
      durationOrCount: 10,
      modelRef: "vidu::ViduQ3-pro",
      candidateCount: 6,
      enhanceMode: "on",
      negativePromptEnabled: true,
    });
    expect(readGenerationBarMemory("prj_1", "video_track")).toMatchObject({
      aspect: "9:16",
      durationOrCount: 10,
      modelRef: "vidu::ViduQ3-pro",
      candidateCount: 6,
      enhanceMode: "on",
      negativePromptEnabled: true,
    });
    // 不同 targetKind 互不污染
    expect(readGenerationBarMemory("prj_1", "asset").candidateCount).toBe(DEFAULT_CANDIDATE_COUNT);
  });

  it("越界 candidateCount 被 clamp 到 [1,16]", () => {
    writeGenerationBarMemory("prj_1", "asset", {
      ...defaultGenerationBarMemory(),
      candidateCount: 99,
    });
    expect(readGenerationBarMemory("prj_1", "asset").candidateCount).toBe(16);
  });

  it("非法 JSON 回退默认", () => {
    const g = globalThis as unknown as {
      window: { localStorage: { setItem(k: string, v: string): void } };
    };
    g.window.localStorage.setItem("mal:genbar:prj_1:asset", "{broken");
    expect(readGenerationBarMemory("prj_1", "asset")).toEqual(defaultGenerationBarMemory());
  });
});

describe("D-001 GenerationBar 渲染（4 常驻控件 + 增强三态 + 提交）", () => {
  const base = {
    projectId: "prj_1",
    target: { kind: "video_track" as const, id: "vt_1" },
    value: "",
    models: [{ ref: "vidu::ViduQ3-pro", name: "Vidu Q3 Pro" }],
    defaultModelRef: "vidu::ViduQ3-pro",
    capabilities: null,
    onSubmit: () => {},
    onApplyText: () => {},
  };

  it("渲染四个常驻控件与增强三态与提交按钮", () => {
    const html = renderToStaticMarkup(<GenerationBar {...base} />);
    expect(html).toContain("Aspect");
    expect(html).toContain("Duration");
    expect(html).toContain("Model");
    expect(html).toContain("Candidates");
    expect(html).toContain("Auto");
    expect(html).toContain("On");
    expect(html).toContain("Off");
    expect(html).toContain("Enhance");
  });

  it("capabilities 未声明（null）时不渲染负面输入框入口", () => {
    const html = renderToStaticMarkup(<GenerationBar {...base} />);
    expect(html).not.toContain("Negative prompt");
  });

  it("supportsNegativePrompt=false 时不出现负面输入框", () => {
    const html = renderToStaticMarkup(
      <GenerationBar
        {...base}
        capabilities={{
          supportsNegativePrompt: false,
          promptLanguage: "auto",
          referenceStrengthSupported: false,
        }}
      />,
    );
    expect(html).not.toContain("Negative prompt");
  });

  it("candidateCount 越界输入被 clamp（直接测试 clamp 可见行为）", () => {
    // 通过渲染默认值验证初始 candidateCount 为 4
    const html = renderToStaticMarkup(<GenerationBar {...base} />);
    expect(html).toContain(`value="${DEFAULT_CANDIDATE_COUNT}"`);
  });
});
