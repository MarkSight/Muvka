/**
 * 视频能力契约与 profile 准入守护（`inputContractFromModel` / `resolveCapabilityProfile`）。
 *
 * 守护的契约：只有声明 `supportsLipsync` 的模型才有 `audio_follow` 槽；profile 准入要求
 * 账号已开启、健康有观测、adapter 实际实现了该 mode，缺一样就 `unavailable` 并给出 gap code；
 * 本地 ComfyUI 还必须先有 workflow 探测，且探测范围与官方基线取交集（探到 1080P 不会让本地
 * H3 多出 1080P）；model id 不得借用别的 service 家族的 profile；同一输入输出字节一致。
 * fixture 的 `checkedAtMs` 是固定时间戳（2025-09-05），只为让指纹可复现，不参与判定。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-018～D-020）
 */
import { describe, expect, it } from "vitest";
import { inputContractFromModel } from "../contractFromModel";
import { resolveCapabilityProfile } from "../productionProfiles";

describe("video capability contracts", () => {
  const base = {
    kind: "video" as const,
    name: "Lipsync test model",
    modelName: "lipsync-test",
    promptFormat: "first_frame" as const,
    maxReferenceImages: 2,
    supportsAudio: false,
    supportsMultiKeyframe: false,
    supportsNegativePrompt: false,
    promptLanguage: "auto" as const,
    referenceStrengthSupported: false,
    durations: [5],
    resolutions: ["720p"],
  };

  it("adds the audio-follow slot only for lipsync-capable models", () => {
    const withoutLipsync = inputContractFromModel({ ...base, supportsLipsync: false });
    const withLipsync = inputContractFromModel({ ...base, supportsLipsync: true });

    expect(withoutLipsync.slots.map((slot) => slot.role)).not.toContain("audio_follow");
    expect(withLipsync.slots.map((slot) => slot.role)).toContain("audio_follow");
    expect(withLipsync.slots.find((slot) => slot.role === "audio_follow")).toMatchObject({
      field: "audio",
      min: 1,
      max: 1,
    });
  });
});

describe("production capability profile admission", () => {
  // 固定 checkedAtMs，只为让 profile 指纹可复现，不参与任何判定。
  const healthy = { status: "healthy" as const, checkedAtMs: 1757100000000 };

  it("admits cloud H3 with account + health evidence on the v2 boundary", () => {
    const resolved = resolveCapabilityProfile({
      service: "minimax_h3_v2",
      modelName: "MiniMax-H3",
      accountEnabled: true,
      health: healthy,
      implementedModes: ["text", "first", "last", "first_last", "reference"],
    });
    expect(resolved.status).toBe("available");
    expect(resolved.profile).not.toBeNull();
    expect(resolved.profile?.constraints).toMatchObject({
      minDurationMs: 4000,
      maxDurationMs: 15000,
      resolutions: ["768P", "2K"],
    });
    expect(resolved.profile?.promptStage).toBe("creative_instruction");
    // H3 的多参考图与首/尾帧角色互斥。
    expect(resolved.profile?.exclusiveModePairs).toContainEqual(["first_last", "reference"]);
  });

  it("never claims availability for an unknown account or unobserved health", () => {
    const noAccount = resolveCapabilityProfile({
      service: "minimax_h3_v2",
      modelName: "MiniMax-H3",
    });
    expect(noAccount.status).toBe("unavailable");
    expect(noAccount.profile).toBeNull();
    expect(noAccount.gaps.map((gap) => gap.code)).toContain("account_not_configured");
    expect(noAccount.gaps.map((gap) => gap.code)).toContain("health_unknown");

    const downHealth = resolveCapabilityProfile({
      service: "minimax_h3_v2",
      modelName: "MiniMax-H3",
      accountEnabled: true,
      health: { status: "down", checkedAtMs: 1 },
    });
    expect(downHealth.gaps.map((gap) => gap.code)).toContain("health_down");
  });

  it("requires observed adapter modes instead of inheriting the official baseline", () => {
    const unresolved = resolveCapabilityProfile({
      service: "minimax_h3_v2",
      modelName: "MiniMax-H3",
      accountEnabled: true,
      health: healthy,
    });
    expect(unresolved.status).toBe("unavailable");
    expect(unresolved.gaps.map((gap) => gap.code)).toContain("adapter_modes_unverified");
  });

  it("blocks local H3 until its own workflow probe lands, regardless of cloud state", () => {
    const unprobed = resolveCapabilityProfile({
      service: "comfyui_local",
      modelName: "comfyui-minimax-h3-ref2va",
      accountEnabled: true,
      health: healthy,
    });
    expect(unprobed.status).toBe("unavailable");
    expect(unprobed.gaps.map((gap) => gap.code)).toContain("workflow_not_probed");

    // 云端 H3 可用，不能因此给本地部署开出云端的分辨率。
    const probed = resolveCapabilityProfile({
      service: "comfyui_local",
      modelName: "comfyui-minimax-h3-ref2va",
      accountEnabled: true,
      health: healthy,
      implementedModes: ["text", "first", "last", "first_last", "reference"],
      workflowProbe: {
        workflowId: "wf_ref2va",
        workflowHash: "sha256_wf",
        nodeMappingVersion: "nm_1",
        resolutions: ["768P", "1080P"],
      },
    });
    expect(probed.status).toBe("available");
    // 1080P 不在本地 H3 契约里：探测范围与基线取交集，未探测到的档位不得漏进来。
    expect(probed.profile?.constraints.resolutions).toEqual(["768P"]);
    expect(probed.profile?.promptStage).toBe("h3_rewrite");
    expect(probed.profile?.workflow).toMatchObject({ workflowId: "wf_ref2va" });
  });

  it("admits Ark Seedance 2.5 with edit/extend and the official reference caps", () => {
    const resolved = resolveCapabilityProfile({
      service: "volcengine_ark",
      modelName: "doubao-seedance-2-5-260628",
      accountEnabled: true,
      health: healthy,
      implementedModes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
    });
    expect(resolved.status).toBe("available");
    expect(resolved.profile?.modes).toContain("edit");
    expect(resolved.profile?.modes).toContain("extend");
    expect(resolved.profile?.constraints).toMatchObject({
      minDurationMs: 4000,
      maxDurationMs: 30000,
      maxImages: 30,
      maxVideos: 10,
      maxAudios: 10,
      maxTotalReferences: 50,
      resolutions: ["480p", "720p", "1080p"],
    });
  });

  it("keeps the legacy v1 Hailuo family on its own contract and flags unimplemented modes", () => {
    const resolved = resolveCapabilityProfile({
      service: "minimax_video_v1",
      modelName: "MiniMax-Hailuo-2.3",
      accountEnabled: true,
      health: healthy,
      implementedModes: ["text", "first", "reference"],
    });
    expect(resolved.status).toBe("unavailable");
    expect(resolved.gaps).toContainEqual({
      code: "mode_not_implemented",
      detail: "mode reference is not in the minimax_video_v1 official contract",
    });
  });

  it("does not let a model id borrow another service family's profile", () => {
    const wrongArkModel = resolveCapabilityProfile({
      service: "volcengine_ark",
      modelName: "doubao-seedance-2-0-260128",
      accountEnabled: true,
      health: healthy,
    });
    expect(wrongArkModel.status).toBe("unavailable");
    expect(wrongArkModel.profile).toBeNull();
    expect(wrongArkModel.gaps.map((gap) => gap.code)).toContain("model_not_declared");

    const wrongDeployment = resolveCapabilityProfile({
      service: "minimax_h3_v2",
      modelName: "doubao-seedance-2-5-260628",
      accountEnabled: true,
      health: healthy,
    });
    expect(wrongDeployment.gaps.map((gap) => gap.code)).toContain("model_not_declared");
  });

  it("does not advertise an unprobed local workflow resolution", () => {
    const result = resolveCapabilityProfile({
      service: "comfyui_local",
      modelName: "comfyui-minimax-h3-ref2va",
      accountEnabled: true,
      health: healthy,
      implementedModes: ["text", "first", "last", "first_last", "reference"],
      workflowProbe: {
        workflowId: "wf",
        workflowHash: "sha",
        nodeMappingVersion: "nodes-1",
        resolutions: ["2K"],
      },
    });
    expect(result.status).toBe("unavailable");
    expect(result.gaps.map((gap) => gap.code)).toContain("workflow_no_supported_resolution");
  });

  it("is deterministic for identical inputs (stable fingerprinting)", () => {
    const args = {
      service: "minimax_h3_v2" as const,
      modelName: "MiniMax-H3",
      accountEnabled: true,
      health: healthy,
    };
    expect(JSON.stringify(resolveCapabilityProfile(args))).toBe(
      JSON.stringify(resolveCapabilityProfile(args)),
    );
  });
});
