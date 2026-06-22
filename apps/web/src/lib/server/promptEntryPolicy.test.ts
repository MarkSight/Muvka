import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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
      expect(source).toContain("enqueueObjectPromptGeneration");
      expect(source).not.toContain("buildRecordingLlmClient");
      expect(source).not.toMatch(/db\.update\((assets|derivedAssets|storyboards)\)/);
      expect(source).not.toContain("professional comic storyboard image prompt generator");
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
    expect(agent).toContain('return { error: "use_generate_object_prompt" }');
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
