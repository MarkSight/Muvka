/**
 * 音色库 / 音效库 / 设定板确认门的接线 tripwire：新界面确实挂在对应页面上，旧入口没有残留。
 *
 * 为什么用源码断言：这些是「某个页面里有没有挂某个组件」的事实，把整页渲染出来需要大量查询夹具，
 * 源码扫描能直接点名是哪个页面少了接线。组件自身的状态与错误展示由各自的 dom 测试覆盖。
 * 守护的契约：
 *   1. 制作页新增「音频」页签并挂 `AudioStagePanel`，既有四个页签的相对顺序不变（用户固定裁决）；
 *   2. 资产页只对角色挂音色卡与设定板确认，且判断条件是 `asset.type === "character"`；
 *   3. 分镜表挂规划警示条；
 *   4. 音效库页是项目内独立路由，带 loading / error 分段；
 *   5. 被取代的「语音绑定（旧版）」入口文案已删除。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(HERE, relative), "utf8");

describe("制作页「音频」页签", () => {
  const source = read("production/page.tsx");

  it("页签追加在视频轨之后，并挂音频面板", () => {
    const order = ["asset_list", "shooting_plan", "storyboard_table", "video_tracks", "audio"].map(
      (kind) => source.indexOf(`{ kind: "${kind}"`),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(source).toContain('active === "audio"');
    expect(source).toContain("<AudioStagePanel");
  });

  it("分镜表挂规划警示条，镜号沿用「场-镜」写法", () => {
    expect(source).toContain("<PlanFindingsList");
    expect(source).toContain("`${row.sceneNo}-${row.order + 1}`");
  });
});

describe("资产页", () => {
  const source = read("assets/page.tsx");

  it("音色卡与设定板确认只对角色资产渲染", () => {
    expect(source).toMatch(/asset\.type === "character" &&[\s\S]{0,80}<CharacterSheetConfirmation/);
    expect(source).toMatch(/asset\.type === "character" && <CharacterVoiceCard/);
  });
});

describe("音效库页", () => {
  it("是项目内独立路由，并带 loading / error 分段", () => {
    const page = read("sound-library/page.tsx");
    expect(page).toContain("<SoundLibraryPanel");
    expect(read("sound-library/loading.tsx")).toContain("StageLoadingShell");
    expect(read("sound-library/error.tsx")).toContain("ErrorPage");
  });
});

describe("旧入口退役", () => {
  it("字典里不再有「语音绑定（旧版）」文案", () => {
    const dictionaries = readFileSync(join(HERE, "../../../lib/i18n/dictionaries.ts"), "utf8");
    expect(dictionaries).not.toContain("legacyToolVoiceBinding");
  });
});
