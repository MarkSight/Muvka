/**
 * styleManual 解析器的真实文本用例：按类型抽资产手册、剥掉 agent 脚手架、解析视频风格标签与质量锁锚点。
 *
 * fixture 说明：`PACK` 是手写的最小风格包样本，标题格式与内置 `style-*` 包一致
 * （`<风格> - <资产类型>生成 · 约束手册`），用来钉住分节边界；real-people 与 90s 动画的 golden 字符串
 * 取自 `packages/skills/library/art-skills/<风格包>/SKILL.md` 的标签表原文，改包文案时这里会失败。
 */
import { join } from "node:path";
import { type MarkArtLandDb, createDb, projects, runMigrations, users } from "@markartland/db";
import { FileSkillSource, builtinLibraryDir } from "@markartland/skills";
import { describe, expect, it } from "vitest";
import {
  artStyleAnchors,
  artStyleVideoTags,
  extractArtManualSection,
  projectVideoRatio,
  stripAgentScaffolding,
} from "./styleManual";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  return db;
}

function seedProject(
  db: MarkArtLandDb,
  patch: { id: string; artStyle?: string; videoRatio?: string },
) {
  db.insert(projects)
    .values({
      id: patch.id,
      userId: "usr_1",
      name: "Project",
      intro: "",
      projectType: "comic_drama",
      artStyle: patch.artStyle ?? "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      videoRatio: patch.videoRatio ?? "9:16",
      imageQuality: "standard",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

const PACK = `
# Global Style

shared rules

# 90s - 人物基础形象生成 · 约束手册

character rules
character design sheet，character turnaround，
图中不要有任何文字

---

# 90s - 道具图像生成 · 约束手册

prop rules
纯道具静物展示，道具独立陈列
图中不要有任何文字

---

# 90s - 场景图生成 · 约束手册

scene rules
单画面主视图
`;

describe("extractArtManualSection", () => {
  it("returns only the character manual plus shared style rules", () => {
    const manual = extractArtManualSection(PACK, "character", false);

    expect(manual).toContain("shared rules");
    expect(manual).toContain("character design sheet");
    expect(manual).toContain("图中不要有任何文字");
    expect(manual).not.toContain("纯道具静物展示");
    expect(manual).not.toContain("单画面主视图");
  });

  it("returns only the prop manual for object assets", () => {
    const manual = extractArtManualSection(PACK, "prop", false);

    expect(manual).toContain("shared rules");
    expect(manual).toContain("纯道具静物展示");
    expect(manual).toContain("图中不要有任何文字");
    expect(manual).not.toContain("character design sheet");
    expect(manual).not.toContain("单画面主视图");
  });

  it("returns only the scene manual for scene assets", () => {
    const manual = extractArtManualSection(PACK, "scene", false);

    expect(manual).toContain("shared rules");
    expect(manual).toContain("单画面主视图");
    expect(manual).not.toContain("character design sheet");
    expect(manual).not.toContain("纯道具静物展示");
  });

  it("regression: realpeople-modern-city's shared prelude no longer leaks scene/prop/roadmap content into character generation（2026-09-05）", () => {
    // 这个包的 README 式前言（按 extractArtManualSection 的「前言 + 匹配分节」契约，对每种对象类型都会保留）
    // 以前会在真正的角色分节之前塞进整份只给作者看的目录：一份覆盖场景空间（写字楼/办公室、城市街头…）的
    // 关键视觉元素总览、道具分类、六向景别表，后面还跟着内部项目阶段规划、使用说明与版本记录。
    // 这些都不是生成指令，但每次角色/道具/场景提示词调用都把它当 system prompt 上下文收下，用无关的
    // 办公室/街头/家居/餐厅场景文字和六个互相竞争的景别选项稀释了角色分节自己那句「只允许中灰无缝背景」，
    // 于是角色图会带回杂乱背景或额外视图。
    const source = new FileSkillSource([builtinLibraryDir()]);
    const pack = source.find("style-realpeople-modern-city")?.instructions ?? "";
    expect(pack).not.toBe("");

    const characterSection = extractArtManualSection(pack, "character", false);
    expect(characterSection).not.toContain("关键视觉元素");
    expect(characterSection).not.toContain("场景视觉元素");
    expect(characterSection).not.toContain("镜头语言元素");
    expect(characterSection).not.toContain("项目阶段规划");
    expect(characterSection).not.toContain("版本记录");
    expect(characterSection).not.toContain("目标受众");
    // 正当的全局约束与角色专属的「只允许干净背景」规则都必须在裁剪后保留。
    expect(characterSection).toContain("严禁内容");
    expect(characterSection).toContain("中灰无缝背景纸");
  });
});

describe("stripAgentScaffolding", () => {
  const withScaffolding = `## Tool Mapping

This skill references workspace tools by legacy names.

| Legacy call | Core tool |
|---|---|
| \`get_planData\` | \`read_project_state\` |

Production state is always scoped to one script episode.

---

# Global Style

shared rules`;

  it("removes the agent Tool Mapping block but keeps the visual bible", () => {
    const stripped = stripAgentScaffolding(withScaffolding);
    expect(stripped).not.toContain("Tool Mapping");
    expect(stripped).not.toContain("read_project_state");
    expect(stripped).not.toContain("script episode");
    expect(stripped.startsWith("# Global Style")).toBe(true);
    expect(stripped).toContain("shared rules");
  });

  it("returns a pack without the block unchanged", () => {
    expect(stripAgentScaffolding(PACK).trim()).toBe(PACK.trim());
  });

  it("is applied before section extraction (no scaffolding leaks into the manual)", () => {
    const manual = extractArtManualSection(withScaffolding, "character", false);
    // 这里没有角色分节 → 回退到整份（已剥离脚手架的）包。
    expect(manual).not.toContain("Tool Mapping");
  });
});

describe("projectVideoRatio", () => {
  it("returns the project's stored ratio", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", videoRatio: "16:9" });
    expect(projectVideoRatio(db, "prj_1")).toBe("16:9");
  });

  it("falls back to 9:16 for a blank/missing ratio", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", videoRatio: "" });
    expect(projectVideoRatio(db, "prj_1")).toBe("9:16");
    expect(projectVideoRatio(db, "missing")).toBe("9:16");
  });
});

describe("artStyleVideoTags", () => {
  it("extracts the live-action anchor for a real-people project", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", artStyle: "realpeople_modern_city" });
    const tags = artStyleVideoTags(db, "prj_1");
    expect(tags.english).toContain("real human actors photography");
    expect(tags.english).toContain("non-CGI non-rendered");
    expect(tags.seedanceCn).toContain("真人都市电影摄影");
  });

  it("extracts the cel-anime anchor for a 90s-anime project", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", artStyle: "2d_90s_japanese_anime" });
    const tags = artStyleVideoTags(db, "prj_1");
    expect(tags.english).toContain("hand-drawn cel animation");
    expect(tags.english).not.toContain("real human actors photography");
  });
});

describe("artStyleAnchors", () => {
  it("extracts the quality-lock positive and negative template for live-action", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", artStyle: "realpeople_modern_city" });
    const anchors = artStyleAnchors(db, "prj_1");
    expect(anchors.positive).toContain("live-action cinematic photography");
    expect(anchors.positive).toContain("no UI elements");
    expect(anchors.negative).toContain("no 3D render");
    expect(anchors.negative).toContain("no 2D cartoon");
    expect(anchors.negative).toContain("no anime");
    // 负向行不得混进正向质量锁行。
    expect(anchors.positive).not.toContain("no 3D render");
  });

  it("extracts the cel-anime suppression terms for a 90s-anime project", () => {
    const db = makeDb();
    seedProject(db, { id: "prj_1", artStyle: "2d_90s_japanese_anime" });
    const anchors = artStyleAnchors(db, "prj_1");
    expect(anchors.positive).toContain("90s anime");
    expect(anchors.negative).toContain("no digital 3D rendering");
  });
});
