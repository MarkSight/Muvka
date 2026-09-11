import { describe, expect, it } from "vitest";
import { candidatePrompt } from "./CanvasCandidateDetails";
import { canvasModelReference, parseCanvasModel } from "./CanvasGenerationControls";

describe("regression: 画布节点模型与候选提示词隔离（2026-09-11）", () => {
  it("区分 provider/model 引用与 ComfyUI 引用", () => {
    expect(parseCanvasModel("replicate::flux-1.1")).toEqual({
      providerId: "replicate",
      modelName: "flux-1.1",
    });
    expect(parseCanvasModel("comfyui-image:workflow-1")).toEqual({
      providerId: "comfyui",
      modelName: "comfyui-image:workflow-1",
    });
    expect(parseCanvasModel(null)).toBeNull();
    expect(canvasModelReference({ providerId: "replicate", modelName: "flux-1.1" })).toBe(
      "replicate::flux-1.1",
    );
  });

  it("从历史快照读取提示词，快照损坏或缺失时返回可区分的无结果", () => {
    expect(candidatePrompt({ id: "c1", filePath: null, state: "done", prompt: "new prompt" })).toBe(
      "new prompt",
    );
    expect(
      candidatePrompt({
        id: "c2",
        filePath: null,
        state: "done",
        generationSnapshotRef: JSON.stringify({ prompt: { final: "snapshot prompt" } }),
      }),
    ).toBe("snapshot prompt");
    expect(
      candidatePrompt({ id: "c3", filePath: null, state: "done", generationSnapshotRef: "broken" }),
    ).toBeNull();
  });
});
