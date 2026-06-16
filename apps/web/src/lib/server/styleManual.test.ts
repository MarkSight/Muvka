import { join } from "node:path";
import { type MarkArtLandDb, createDb, projects, runMigrations, users } from "@markartland/db";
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
    // No character section here → falls back to the whole (stripped) pack.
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
    // The negative line must not bleed into the positive quality-lock line.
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
