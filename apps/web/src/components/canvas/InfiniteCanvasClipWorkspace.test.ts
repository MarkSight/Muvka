/**
 * 推广片段画布的画幅契约：横竖两列分开渲染、节点按真实轨画幅布局，以及画幅来源徽标与提示词入口。
 *
 * 为什么混用行为与源码断言：徽标渲染与提示词请求体是纯展示/纯函数，直接调用断言；「画布里有两条列容器、
 * 页面里没有提示词模板」属于页面装配事实，读源码文本即可。
 * 注意：`source` 是模块加载时读一次的整份 `InfiniteCanvas.tsx` 文本，任何一处片段缺失都会让用例失败。
 * fixture：`lookupDepths` 固定 1/2/3/4，对应解析顺序 request → track → project → default；徽标渲染成
 * `aspect · label · depth` 三段。
 * 被扫描文件：`InfiniteCanvas.tsx`，其文件头登记了注释禁区。
 * 守护的契约：两条列容器的 `data-testid`（`canvas-track-column-16-9` / `-9-16`）与布局读 `aspectRatio`、
 * `trackAspectColumn`；徽标源集合与 `resolveTrackAspect` 的 `TrackAspectSource` 严格相等；提示词只走
 * `buildPromptGenerationRequest` → `/prompts/generate` 且 `mode: "regenerate"`，页面不得内联提示词模板。
 * 来源：`docs/designs/2026-08-12-无限画布瀑布视图.md`（徽标在 `CanvasCard.tsx` 复刻同构组件，因为模块边界
 * 不允许它 import `InfiniteCanvas.tsx`）。
 */
import { readFileSync } from "node:fs";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  TRACK_ASPECT_SOURCE_BADGES,
  TrackAspectBadge,
  buildPromptGenerationRequest,
} from "./InfiniteCanvas";

const source = readFileSync(new URL("./InfiniteCanvas.tsx", import.meta.url), "utf8");

describe("promo clip canvas aspect columns", () => {
  it("renders separate landscape and portrait track columns", () => {
    expect(source).toContain('data-testid="canvas-track-column-16-9"');
    expect(source).toContain('data-testid="canvas-track-column-9-16"');
    expect(source).toContain("16:9");
    expect(source).toContain("9:16");
  });

  it("uses each real track row aspect when laying out canvas nodes", () => {
    expect(source).toContain("aspectRatio");
    expect(source).toContain("trackAspectColumn");
  });
});

describe("track aspect source badges", () => {
  const sources = ["request", "track", "project", "default"] as const;

  it("renders the current aspect and lookup source for every resolver layer", () => {
    const lookupDepths = { request: 1, track: 2, project: 3, default: 4 } as const;
    for (const source of sources) {
      const html = renderToStaticMarkup(
        createElement(TrackAspectBadge, { aspect: "9:16", source }),
      );
      expect(html).toContain('data-testid="track-aspect-badge"');
      expect(html).toContain(`data-aspect-source="${source}"`);
      expect(html).toContain(`data-aspect-lookup-depth="${lookupDepths[source]}"`);
      const label =
        DICTIONARIES.en[TRACK_ASPECT_SOURCE_BADGES[source] as keyof typeof DICTIONARIES.en];
      expect(html).toContain(`9:16 · ${label} · ${lookupDepths[source]}`);
    }
  });

  it("keeps the badge source set exactly equal to resolveTrackAspect's source union", () => {
    type BadgeSource = keyof typeof TRACK_ASPECT_SOURCE_BADGES;
    type ExactSourceSet = [
      Exclude<BadgeSource, TrackAspectSource>,
      Exclude<TrackAspectSource, BadgeSource>,
    ] extends [never, never]
      ? true
      : false;
    const exactSourceSet: ExactSourceSet = true;

    expect(exactSourceSet).toBe(true);
    expect(Object.keys(TRACK_ASPECT_SOURCE_BADGES).sort()).toEqual([...sources].sort());
  });
});

describe("canvas prompt regeneration entrypoint", () => {
  it("uses the canonical prompt endpoint and standard prompt_generation mode for a track node", () => {
    const request = buildPromptGenerationRequest("project-1", {
      kind: "track",
      refId: "track-1",
      prompt: "edited track prompt",
    });

    expect(request.path).toBe("/api/projects/project-1/prompts/generate");
    expect(request.init).toEqual({
      method: "POST",
      json: {
        target: { kind: "video_track", id: "track-1" },
        mode: "regenerate",
      },
    });
  });

  it("keeps the page free of prompt templates and routes the inspector action through the helper", () => {
    expect(source).toContain("buildPromptGenerationRequest(projectId, node)");
    expect(source).toContain("onClick={onGeneratePrompt}");
    expect(source).not.toContain("professional comic storyboard image prompt generator");
  });
});
