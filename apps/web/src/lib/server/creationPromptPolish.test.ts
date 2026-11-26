import type { LlmCallInput, LlmClient, LlmResponse } from "@muvka/agent";
import { describe, expect, it, vi } from "vitest";

/*
 * AI 润色：模型专属技能注入 + 统一 LLM 调用契约。真实技能库（packages/skills
 * library）+ 内存 SQLite；文本模型用脚本化客户端替身，只断言它收到了什么。
 */

const { createDb, runMigrations } = await import("@muvka/db");
const db = createDb(":memory:");
runMigrations(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { buildPolishSystemPrompt, loadPolishSkillText, polishCreationPrompt, polishSkillFor } =
  await import("./creationPromptPolish");

function scripted(text: string): { llm: LlmClient; calls: LlmCallInput[] } {
  const calls: LlmCallInput[] = [];
  return {
    calls,
    llm: {
      call: async (input) => {
        calls.push(input);
        return { text } as LlmResponse;
      },
    },
  };
}

const base = {
  text: "少女在雨夜街头回头",
  familyId: "minimax-h3-local",
  modality: "video" as const,
  mode: "text" as const,
  references: { image: 0, video: 0, audio: 0 },
  durationSec: 5,
  aspect: "9:16",
  nativeAudio: true,
};

describe("creation prompt polish", () => {
  it("routes each family/route to its own skill and structure resource", () => {
    expect(polishSkillFor("minimax-h3-local", "video", "text")).toEqual({
      name: "minimax-h3",
      resources: ["references/base-prompt.md"],
    });
    expect(polishSkillFor("minimax-h3-local", "video", "reference").resources).toEqual([
      "references/reference-prompt.md",
    ]);
    expect(polishSkillFor("seedance-2-5", "video", "text").name).toBe("seedance-prompting");
    expect(polishSkillFor("kling-3-0", "video", "first").name).toBe("kling-prompting");
    expect(polishSkillFor("vidu:viduq3-pro", "video", "reference").name).toBe("vidu-q3-prompting");
    expect(polishSkillFor("wan-dashscope:wan2.6-i2v", "video", "first").name).toBe(
      "wan-video-prompting",
    );
    expect(polishSkillFor("doubao-seedream-5-0-pro", "image", "reference").name).toBe(
      "seedream-image-prompting",
    );
    expect(polishSkillFor("qwen-image-studio", "image", "first").name).toBe("qwen-image-prompting");
    expect(polishSkillFor("comfyui-image-local", "image", "text").name).toBe("image-gen-usage");
  });

  it("loads Kling, Vidu Q3, Wan, Seedream, and Qwen-Image dedicated prompting skills without tool scaffolding", () => {
    for (const [familyId, modality, marker] of [
      ["kling-3-0", "video", "可灵（Kling）"],
      ["vidu:viduq3-pro", "video", "Vidu Q3"],
      ["wan-dashscope:wan2.6-i2v", "video", "通义万相（Wan）"],
      ["doubao-seedream-5-0-pro", "image", "Seedream"],
      ["qwen-image-studio", "image", "Qwen-Image 2.1"],
    ] as const) {
      const text = loadPolishSkillText(polishSkillFor(familyId, modality, "text"));
      expect(text).toContain(marker);
      expect(text).not.toContain("## Runtime Tool Use");
    }
  });

  it("injects the real H3 skill (without its tool section) plus the route's structure", () => {
    const baseText = loadPolishSkillText(polishSkillFor("minimax-h3-local", "video", "text"));
    expect(baseText).toContain("MiniMax H3");
    expect(baseText).toContain("Base 结构参考");
    expect(baseText).not.toContain("## Runtime Tool Use");
    const refText = loadPolishSkillText(polishSkillFor("minimax-h3-local", "video", "reference"));
    expect(refText).toContain("Reference 结构参考");
  });

  it("states the target spec and forbids parameter fields / negative prompts", () => {
    const system = buildPolishSystemPrompt(base, "SKILL");
    expect(system).toContain("5 秒");
    expect(system).toContain("画幅 9:16");
    expect(system).toContain("原生输出音画");
    expect(system).toContain("不写负向提示");
    expect(system).toContain("SKILL");
  });

  it("calls the text model under the unified contract and cleans the answer", async () => {
    const { llm, calls } = scripted("润色后的提示词：画面：雨夜霓虹街头，镜头缓慢推进……");
    const outcome = await polishCreationPrompt(db, "usr_1", base, { llm });
    expect(outcome).toEqual({ ok: true, text: "画面：雨夜霓虹街头，镜头缓慢推进……" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ purpose: "worker_text", maxOutputTokens: 2048, tools: [] });
    expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.system).toContain("Base 结构参考");
  });

  it("reports an empty answer instead of wiping the draft", async () => {
    const { llm } = scripted("   ");
    expect(await polishCreationPrompt(db, "usr_1", base, { llm })).toEqual({
      ok: false,
      reason: "empty_result",
    });
  });

  it("reports a missing text connection as its own outcome", async () => {
    expect(await polishCreationPrompt(db, "usr_nobody", base)).toEqual({
      ok: false,
      reason: "text_model_unavailable",
    });
  });
});
