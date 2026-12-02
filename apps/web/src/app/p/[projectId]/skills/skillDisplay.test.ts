import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  skillDescription,
  skillExecutionLabel,
  skillPackageLabel,
  skillRowLabels,
} from "./skillDisplay";

describe("skill display i18n", () => {
  it("localizes builtin skill descriptions", () => {
    expect(
      skillDescription("adaptation-strategy", "zh", "Produce the adaptation strategy workspace"),
    ).toBe("生成改编策略工作区：删减/合并、冲突强化、节奏与时长控制。");
    expect(
      skillDescription("adaptation-strategy", "ja", "Produce the adaptation strategy workspace"),
    ).toBe("脚色戦略ワークスペースを作成します（削除/統合、対立強化、テンポ、尺管理）。");
  });

  it("localizes directing, storyboarding, and model prompting skills for admin skill details", () => {
    expect(skillPackageLabel("production-skills", "zh")).toBe("导演与分镜技法");
    expect(skillPackageLabel("audio-skills", "zh")).toBe("配音与声效技法");
    for (const [slug, zhTitle] of [
      ["cinematic-staging-montage", "电影场面调度与蒙太奇"],
      ["director-camera-archetypes", "导演镜头流派模板"],
      ["spatial-blocking-geometry", "三维走位与三角机位几何"],
      ["vertical-drama-framing", "竖屏短剧构图与黄金钩子"],
      ["comic-motion-directing", "动态漫与漫剧分格演出"],
      ["action-choreography-techniques", "动作武打三拍拆镜"],
      ["first-last-keyframe-techniques", "首尾帧双端取态与预算"],
      ["character-sheet-consistency", "角色三视图与防崩脸"],
      ["scene-environment-mastering", "场景多视角母版与锚点"],
      ["video-track-assembly-pacing", "视频轨分轨编组与节奏"],
      ["continuity-audit-checklist", "跨场跨集防穿帮核查"],
      ["short-drama-hook-pacing", "微短剧四级卡点与节奏"],
      ["dialogue-subtext-polish", "影视对白与潜台词打磨"],
      ["voice-acting-tts-directing", "角色音色与情感配音指导"],
      ["diegetic-sound-foley-design", "环境声场与动作拟音"],
      ["kling-prompting", "可灵 Kling 导演提示词"],
      ["vidu-q3-prompting", "生数 Vidu Q3 漫剧提示词"],
      ["wan-video-prompting", "通义万相 Wan 视频提示词"],
      ["seedream-image-prompting", "即梦 Seedream 图像提示词"],
      ["qwen-image-prompting", "Qwen-Image 本地图像提示词"],
    ] as const) {
      expect(skillRowLabels(slug, slug, "zh")).toEqual({ title: zhTitle, id: slug });
      expect(skillDescription(slug, "zh", "fallback")).not.toBe("fallback");
    }
  });

  it("falls back to source descriptions for custom skills", () => {
    expect(skillDescription("custom-skill", "zh", "Custom description")).toBe("Custom description");
  });

  it("localizes execution labels", () => {
    expect(skillExecutionLabel("inject", "zh")).toBe("注入上下文");
    expect(skillExecutionLabel("subagent", "ja")).toBe("サブエージェント");
  });
});

describe("skill row labels", () => {
  it("shows the id only once when it equals the title", () => {
    expect(skillRowLabels("custom-skill", "custom-skill", "en")).toEqual({
      title: "custom-skill",
      id: null,
    });
  });

  it("keeps the id as a secondary label when the title differs", () => {
    expect(skillRowLabels("adaptation-strategy", "adaptation-strategy", "zh")).toEqual({
      title: "改编策略",
      id: "adaptation-strategy",
    });
  });

  it("falls back to the skill name when the node has no id", () => {
    expect(skillRowLabels("custom-skill", "", "en")).toEqual({
      title: "custom-skill",
      id: null,
    });
  });
});

describe("skills page detail pane", () => {
  it("opens the document from the package directory and offers a return path", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("data-reading={!!(selectedSkill || selectedFilePath)}");
    expect(source).toContain("skill-back");
  });
});
