import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSessions, assets, createDb, runMigrations } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recoverLegacyAssetMediaFromSessionSnapshots } from "./legacyAssetMediaRecovery";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("legacy asset media recovery", () => {
  let root: string;
  let previousRoot: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mal-legacy-media-"));
    previousRoot = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = root;
    mkdirSync(join(root, "storage", "images"), { recursive: true });
    writeFileSync(join(root, "storage", "images", "hero.png"), "image");
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });

  it("regression: 历史会话保留准确资产图片映射时恢复仍存在的文件（2026-07-29）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_hero",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        description: "",
        prompt: "",
        generationState: "idle",
        relatedScriptIds: [],
        relatedStoryboardIds: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(agentSessions)
      .values({
        id: "ses_1",
        projectId: "prj_1",
        systemPrompt: "",
        messages: [
          {
            role: "tool",
            content: JSON.stringify([
              {
                id: "ast_hero",
                projectId: "prj_1",
                generatedImagePath: "C:\\Users\\Old\\.markartland\\storage\\images\\hero.png",
                generationState: "succeeded",
              },
              {
                id: "ast_foreign",
                projectId: "prj_other",
                generatedImagePath: "C:\\Users\\Old\\.markartland\\storage\\images\\hero.png",
                generationState: "succeeded",
              },
            ]),
          },
        ],
        model: "model",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(recoverLegacyAssetMediaFromSessionSnapshots(db)).toBe(1);
    expect(db.select().from(assets).where(eq(assets.id, "ast_hero")).get()).toMatchObject({
      generatedImagePath: "storage/images/hero.png",
      generationState: "succeeded",
    });
    expect(recoverLegacyAssetMediaFromSessionSnapshots(db)).toBe(0);
  });
});
