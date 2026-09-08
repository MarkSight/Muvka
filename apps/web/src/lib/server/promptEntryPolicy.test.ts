import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type GenerationSnapshot,
  computeSnapshotCanonicalHash,
  defaultStableHash,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  PromptEntryPolicyError,
  allowSnapshotCompilation,
  assertUnauthorizedRewrite,
  hasManualLock,
  isSnapshotAuthorized,
} from "./promptEntryPolicy";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("单对象提示词入口 policy tripwire", () => {
  it("四个旧 route 只适配统一服务，不再包含独立模板、LLM 调用或直接写库", () => {
    const routes = [
      "src/app/api/projects/[projectId]/assets/[assetId]/prompt/route.ts",
      "src/app/api/projects/[projectId]/assets/derived/[derivedId]/prompt/route.ts",
      "src/app/api/projects/[projectId]/storyboards/[storyboardId]/prompt/route.ts",
      "src/app/api/projects/[projectId]/tracks/prompt/route.ts",
    ];
    for (const path of routes) {
      const source = read(path);
      // Either the service directly, or the shared responder that wraps it and
      // adds the standard task-submission shape + PromptGenerationError mapping.
      expect(source).toMatch(/enqueueObjectPromptGeneration|respondToPromptGeneration/);
      expect(source).not.toContain("buildRecordingLlmClient");
      expect(source).not.toMatch(/db\.update\((assets|derivedAssets|storyboards)\)/);
      expect(source).not.toContain("professional comic storyboard image prompt generator");
    }
  });

  it("四个旧 route 与 /prompts/generate 返回同一提交结构与同一错误映射", () => {
    // 单对象入口曾各自返回 {taskId,state,reused}，客户端却按 TaskSubmissionResponse
    // 解析 → summarizeTaskSubmission 恒为 0；三个 route 还完全没有 catch，
    // PromptGenerationError 直接变成不可读的 500。
    const responder = read("src/lib/server/promptGenerationResponse.ts");
    expect(responder).toContain("singleTaskSubmission");
    expect(responder).toContain("PromptGenerationError");

    for (const path of [
      "src/app/api/projects/[projectId]/prompts/generate/route.ts",
      "src/app/api/projects/[projectId]/assets/[assetId]/prompt/route.ts",
      "src/app/api/projects/[projectId]/assets/derived/[derivedId]/prompt/route.ts",
      "src/app/api/projects/[projectId]/storyboards/[storyboardId]/prompt/route.ts",
    ]) {
      expect(read(path)).toContain("respondToPromptGeneration");
    }
  });

  it("批量视频提示词不再绕过标准服务创建 video_prompt_generation 任务", () => {
    const source = read("src/app/api/projects/[projectId]/tracks/prompt/route.ts");
    // 单轨与批量都必须走 enqueueObjectPromptGeneration（依赖闭包 + 指纹 + 启用校验）；
    // 退役的旁路 task 类型不得再被创建。
    expect(source).toContain("enqueueObjectPromptGeneration");
    expect(source).not.toContain("video_prompt_generation");
  });

  it("所有首次创建对象的入口都经标准服务注入提示词（autoEnqueueObjectPrompt）", () => {
    // 每个会新建带 prompt 字段对象的 owner 都必须把首次产物交给标准服务授权，
    // 否则风格注入会在该入口静默缺失（gap #2/#3/#4 的复发面）。
    const owners = [
      "src/lib/server/agent.ts", // write_project_state: 资产/衍生/分镜
      "src/lib/server/workers.ts", // asset_extraction worker
      "src/app/api/projects/[projectId]/canvas/node/route.ts", // 画布建节点
    ];
    for (const path of owners) {
      expect(read(path)).toContain("autoEnqueueObjectPrompt");
    }
  });

  it("制作页和无限画布的单对象动作都请求标准 API", () => {
    const production = read("src/app/p/[projectId]/production/page.tsx");
    const canvas = read("src/components/canvas/InfiniteCanvas.tsx");

    expect(production.match(/\/prompts\/generate/g)?.length).toBeGreaterThanOrEqual(3);
    expect(canvas).toContain("/prompts/generate");
    expect(canvas).not.toContain("/storyboards/${node.refId}/prompt");
    expect(canvas).not.toContain("/assets/${node.refId}/prompt");
  });

  it("Agent 和媒体 worker 不再隐式改写对象提示词", () => {
    const agent = read("src/lib/server/agent.ts");
    const workers = read("src/lib/server/workers.ts");

    expect(agent).toContain("async generateObjectPrompt(input)");
    expect(agent).toContain('assertTaskCreatable({ type, entrypoint: "agent_tool" })');
    expect(agent).not.toContain("agent_asset_prompt_polish");
    expect(workers).not.toContain("ensureAssetPromptPolished");
    expect(workers).not.toContain("ensureDerivedAssetPromptPolished");
  });

  it("四类目标均由共享 schema 和统一 resolver 显式分类", () => {
    const shared = read("../../packages/shared/src/promptAuthoring.ts");
    const service = read("src/lib/server/promptGeneration.ts");
    for (const kind of ["asset", "derived_asset", "storyboard", "video_track"]) {
      expect(shared).toContain(`"${kind}"`);
    }
    expect(service).toContain('target.kind === "asset"');
    expect(service).toContain('target.kind === "derived_asset"');
    expect(service).toContain('target.kind === "storyboard"');
    expect(service).toContain('target.kind === "video_track"');
  });
});

describe("C-05 promptEntryPolicy — snapshot authorization", () => {
  function makeValidSnapshot(): GenerationSnapshot {
    const base: GenerationSnapshot = {
      snapshotId: "snap_test_001",
      mode: "text",
      planRef: { planId: "plan_001", revision: 1 },
      groupId: "grp_001",
      profileRef: { profileId: "prof_img_v1", profileVersion: 1 },
      adapter: "productionPromptCompiler@1.0.0",
      prompt: { stage: "creative_instruction", final: "generate a character portrait" },
      parameters: {
        targetDurationMs: 5000,
        providerDurationSec: 5,
        resolution: "1920x1080",
        aspectRatio: "16:9",
        seed: null,
        generateAudio: false,
        frameCount: null,
      },
      references: [],
      canonicalHash: "pending",
    };
    base.canonicalHash = computeSnapshotCanonicalHash(base);
    return base;
  }

  it("valid snapshot is authorized", () => {
    const snapshot = makeValidSnapshot();
    const result = isSnapshotAuthorized(snapshot);
    expect(result.authorized).toBe(true);
    expect(result.reason).toBe("snapshot_authorized");
  });

  it("snapshot without snapshotId is unauthorized", () => {
    const snapshot = { ...makeValidSnapshot(), snapshotId: "" };
    const result = isSnapshotAuthorized(snapshot);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("snapshot_id_missing");
  });

  it("snapshot without planRef is unauthorized", () => {
    const snapshot = { ...makeValidSnapshot(), planRef: { planId: "", revision: 0 } };
    const result = isSnapshotAuthorized(snapshot);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("snapshot_plan_ref_missing");
  });

  it("snapshot without profileRef is unauthorized", () => {
    const snapshot = { ...makeValidSnapshot(), profileRef: { profileId: "", profileVersion: 0 } };
    const result = isSnapshotAuthorized(snapshot);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("snapshot_profile_ref_missing");
  });

  it("snapshot without canonicalHash is unauthorized", () => {
    const snapshot = { ...makeValidSnapshot(), canonicalHash: "" };
    const result = isSnapshotAuthorized(snapshot);
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("snapshot_canonical_hash_missing");
  });

  it("allowSnapshotCompilation: first-time generation is always allowed", () => {
    const snapshot = makeValidSnapshot();
    const auth = isSnapshotAuthorized(snapshot);
    const result = allowSnapshotCompilation(auth, null);
    expect(result.authorized).toBe(true);
    expect(result.reason).toBe("first_time_generation");
  });

  it("allowSnapshotCompilation: manual lock protects existing prompt from overwrite", () => {
    const snapshot = makeValidSnapshot();
    const auth = isSnapshotAuthorized(snapshot);
    const result = allowSnapshotCompilation(auth, "existing manual prompt", "manual");
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("manual_lock_protected");
  });

  it("allowSnapshotCompilation: locked prompt status also protected", () => {
    const snapshot = makeValidSnapshot();
    const auth = isSnapshotAuthorized(snapshot);
    const result = allowSnapshotCompilation(auth, "locked prompt text", "locked");
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("manual_lock_protected");
  });

  it("allowSnapshotCompilation: unauthorized snapshot cannot overwrite non-locked prompt", () => {
    const badSnapshot = { ...makeValidSnapshot(), snapshotId: "" };
    const auth = isSnapshotAuthorized(badSnapshot);
    const result = allowSnapshotCompilation(auth, "existing non-locked prompt", "authored");
    expect(result.authorized).toBe(false);
    expect(result.reason).toBe("snapshot_id_missing");
  });

  it("allowSnapshotCompilation: authorized snapshot can overwrite non-locked prompt", () => {
    const snapshot = makeValidSnapshot();
    const auth = isSnapshotAuthorized(snapshot);
    const result = allowSnapshotCompilation(auth, "existing non-locked prompt", "authored");
    expect(result.authorized).toBe(true);
    expect(result.reason).toBe("snapshot_authorized");
  });

  it("hasManualLock returns true for manual status", () => {
    expect(hasManualLock("some prompt", "manual")).toBe(true);
  });

  it("hasManualLock returns true for locked status", () => {
    expect(hasManualLock("some prompt", "locked")).toBe(true);
  });

  it("hasManualLock returns false for authored status", () => {
    expect(hasManualLock("some prompt", "authored")).toBe(false);
  });

  it("hasManualLock returns false for empty prompt", () => {
    expect(hasManualLock("", "manual")).toBe(false);
    expect(hasManualLock(null, "manual")).toBe(false);
  });

  it("assertUnauthorizedRewrite throws for unauthorized writes", () => {
    expect(() => assertUnauthorizedRewrite(false, "direct_db_write")).toThrow(
      PromptEntryPolicyError,
    );
  });

  it("assertUnauthorizedRewrite does not throw for allowed writes", () => {
    expect(() => assertUnauthorizedRewrite(true, "standard_path")).not.toThrow();
  });
});
