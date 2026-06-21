import type { LlmClient } from "@markartland/agent";
import { describe, expect, it } from "vitest";
import { polishAssetImagePrompt, promptLooksPolished } from "./assetPrompt";

describe("asset prompt polishing", () => {
  it("does not treat a short in-scene character description as a reusable asset prompt", () => {
    expect(
      promptLooksPolished(
        "character",
        "冰冷女声的AI系统，蓝色全息眼在监控中心屏幕中央睁开，瞳孔收缩锁定目标。",
      ),
    ).toBe(false);
    expect(
      promptLooksPolished(
        "character",
        "女性角色四视图设定图，90s anime style，character design sheet，character turnaround，正视图+侧视图+后视图，图中不要有任何文字",
      ),
    ).toBe(true);
  });

  it("uses the selected art manual as the LLM system prompt", async () => {
    const calls: Parameters<LlmClient["call"]>[0][] = [];
    const llm: LlmClient = {
      async call(input) {
        calls.push(input);
        return {
          text: "女性角色四视图设定图，90s anime style，character design sheet，character turnaround，图中不要有任何文字",
          toolCalls: [],
          usage: { promptTokens: 0, completionTokens: 0 },
        };
      },
    };

    const prompt = await polishAssetImagePrompt({
      llm,
      model: "test/model",
      manual: "REFERENCE_CHARACTER_MANUAL",
      type: "character",
      name: "AI系统T-01",
      description: "冷淡疏离的女性AI系统，未来都市制服，透明护目镜。",
      concise: "冰冷女声的AI系统，蓝色全息眼在监控中心屏幕中央睁开。",
    });

    expect(prompt).toContain("character design sheet");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.system).toBe("REFERENCE_CHARACTER_MANUAL");
    expect(calls[0]?.messages[0]?.content).toContain("AI系统T-01");
    expect(calls[0]?.messages[0]?.content).toContain("Output ONLY the prompt text");
    // Character calls restate the proportion mandate so it is never dropped.
    expect(calls[0]?.messages[0]?.content).toContain("head-to-body ratio");
  });

  it("enforces design-sheet structure when the model ignores the manual", async () => {
    // The polish model returned thin in-scene prose instead of a design sheet.
    // The pipeline must not store it verbatim — it must force the manual's
    // structural mandate onto it (this is the exact failure the user hit).
    const llm: LlmClient = {
      async call() {
        return {
          text: "female, ancient Chinese attire, elegant and calm demeanor, carrying a wooden tray, attentive posture",
          toolCalls: [],
          usage: { promptTokens: 0, completionTokens: 0 },
        };
      },
    };

    const prompt = await polishAssetImagePrompt({
      llm,
      model: "m",
      manual: "REFERENCE_CHARACTER_MANUAL",
      type: "character",
      name: "侍女",
      description: "古装侍女",
      concise: "",
    });

    // Output now satisfies the same contract the rest of the pipeline checks.
    expect(promptLooksPolished("character", prompt)).toBe(true);
    expect(prompt).toContain("character design sheet");
    expect(prompt).toContain("front view");
    // The model's description is preserved inside the enforced scaffolding.
    expect(prompt).toContain("ancient Chinese attire");
  });

  it("restates the type-specific mandate for scene and prop calls", async () => {
    const seen: Record<string, string> = {};
    const llm: LlmClient = {
      async call(input) {
        const content = String(input.messages[0]?.content ?? "");
        const type = content.includes("this scene") ? "scene" : "prop";
        seen[type] = content;
        return { text: "ok", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 } };
      },
    };
    const base = { llm, model: "m", manual: "MANUAL", name: "X", concise: "" };
    await polishAssetImagePrompt({ ...base, type: "scene", description: "a rainy alley" });
    await polishAssetImagePrompt({ ...base, type: "prop", description: "a brass key" });

    expect(seen.scene).toContain("NO people");
    expect(seen.scene).toContain("foreground, midground and background");
    expect(seen.prop).toContain("still life");
    expect(seen.prop).toContain("not held or worn");
  });

  it("falls back to object-level framing when prompt polishing cannot call the model", async () => {
    const llm: LlmClient = {
      async call() {
        throw new Error("no model");
      },
    };

    const prompt = await polishAssetImagePrompt({
      llm,
      model: undefined,
      manual: "REFERENCE_CHARACTER_MANUAL",
      type: "character",
      name: "AI系统T-01",
      description: "冷淡疏离的女性AI系统，未来都市制服，透明护目镜。",
      concise: "冰冷女声的AI系统，蓝色全息眼在监控中心屏幕中央睁开。",
    });

    expect(prompt).toContain("character design sheet");
    expect(prompt).toContain("character turnaround");
    expect(prompt).toContain("图中不要有任何文字");
    expect(prompt).not.toContain("监控中心屏幕中央睁开");
  });
});
