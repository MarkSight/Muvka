import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { describe, expect, it } from "vitest";
import {
  COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A,
  COMFY_IMAGE_FAMILY_STUDIO,
  comfyWorkflowGenerationFamily,
} from "./comfyWorkflowFamilies";

// 2026-10-09 族选档（docs/designs/2026-10-09-资产清单图片模型选择.md D-006）：族标注是
// `/api/comfy-files` 与工具条族折叠之间的协议值，判定源与 productionProfiles 的钉住 id 同源。
describe("comfyWorkflowGenerationFamily", () => {
  it("studio 图片五档归 qwen-image-studio 族", () => {
    for (const id of [
      COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i,
      COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1,
      COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2,
      COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1,
      COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2,
    ]) {
      expect(comfyWorkflowGenerationFamily(id)).toBe(COMFY_IMAGE_FAMILY_STUDIO);
    }
  });

  it("已退役的 Config A 文生图单独标注 legacy 族", () => {
    expect(comfyWorkflowGenerationFamily(COMFYUI_LOCAL_WORKFLOW_IDS.image)).toBe(
      COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A,
    );
  });

  it("studio 视频与未知 id 不属于任何图片族", () => {
    expect(comfyWorkflowGenerationFamily(COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoI2v)).toBeNull();
    expect(comfyWorkflowGenerationFamily("cwf_unknown")).toBeNull();
  });
});
