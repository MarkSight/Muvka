import { COMFYUI_LOCAL_WORKFLOW_IDS as ids } from "@muvka/providers";
import { describe, expect, it } from "vitest";
import { routeVideoModelByMaterials } from "./trackVideoModelRouting";

const studioText = `comfyui::comfyui-minimax-h3-studio-t2v:${ids.studioVideoT2v}`;

describe("视频按当前素材选档", () => {
  it.each([
    [[], "t2v", ids.studioVideoT2v],
    [[{ role: "first_frame" }], "i2v", ids.studioVideoI2v],
    [[{ role: "first_frame" }, { role: "last_frame" }], "fl2v", ids.studioVideoFl2v],
    [[{ role: "reference_image" }], "t2v", ids.studioVideoT2v],
    [[{ role: "last_frame" }], "t2v", ids.studioVideoT2v],
  ])("素材 %j 使用 %s", (references, mode, workflowId) => {
    expect(routeVideoModelByMaterials({ defaultModel: studioText, references })).toBe(
      `comfyui::comfyui-minimax-h3-studio-${mode}:${workflowId}`,
    );
  });

  it("存着口型模式但已有首帧时，默认走图生视频", () => {
    expect(
      routeVideoModelByMaterials({
        defaultModel: `comfyui::comfyui-video:${ids.studioVideoLipsync}`,
        references: [{ role: "first_frame" }],
      }),
    ).toBe(`comfyui::comfyui-minimax-h3-studio-i2v:${ids.studioVideoI2v}`);
  });

  it("通用默认工作流解析为 H3 后，按当前首帧选图生视频", () => {
    expect(
      routeVideoModelByMaterials({
        defaultModel: "comfyui::comfyui-video",
        defaultWorkflowId: ids.studioVideoLipsync,
        references: [{ role: "first_frame" }],
      }),
    ).toBe(`comfyui::comfyui-minimax-h3-studio-i2v:${ids.studioVideoI2v}`);
  });

  it("Config A 在同一部署内选图生视频", () => {
    expect(
      routeVideoModelByMaterials({
        defaultModel: `comfyui::comfyui-minimax-h3-configa-t2v:${ids.h3ConfigAT2v}`,
        references: [{ role: "first_frame" }],
      }),
    ).toBe(`comfyui::comfyui-minimax-h3-configa-i2v:${ids.h3ConfigAI2v}`);
  });

  it("显式指定工作流时不覆盖用户选择，也不读取素材", () => {
    expect(
      routeVideoModelByMaterials({
        requestedModel: "comfyui::comfyui-video:custom",
        defaultModel: studioText,
        references: null,
      }),
    ).toBe("comfyui::comfyui-video:custom");
  });

  it.each([
    "cloud::h3",
    "personal::comfyui-minimax-h3-studio-t2v",
    "comfyui::comfyui-video:custom",
    null,
  ])("未知模型 %s 不换来源或猜测工作流", (defaultModel) => {
    expect(
      routeVideoModelByMaterials({ defaultModel, references: [{ role: "first_frame" }] }),
    ).toBe(defaultModel);
  });

  it("素材读取不可用时保持原引用，不把未知状态判成无图", () => {
    expect(routeVideoModelByMaterials({ defaultModel: studioText, references: null })).toBe(
      studioText,
    );
  });
});
