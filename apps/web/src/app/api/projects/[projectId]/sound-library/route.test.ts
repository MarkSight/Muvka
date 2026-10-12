import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import {
  makeRouteKitDb,
  projectContext,
  seedAudioVersion,
} from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { setProjectSoundChoice } from "@/lib/server/dataObjects/projectSoundChoiceCommands";
import { registerSoundEntry } from "@/lib/server/dataObjects/soundLibraryCommands";
import { BUILTIN_SOUND_RECIPES } from "@/lib/server/soundLibrary/builtinRecipes";
import { GET } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-sound-list-"));
const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const license = { kind: "own" as const, declaredByUserId: "usr_1", declaredAt: 1 };
let db: MarkArtLandDb;

function register(projectId: string, label: string, extra: Record<string, unknown> = {}) {
  const result = registerSoundEntry(db, projectContext(projectId), {
    mediaVersionId: seedAudioVersion(db, dataRoot, `${projectId}_${label}`),
    layer: "ambient",
    category: "amb.wind",
    source: "user_recorded",
    license,
    title: label,
    ...extra,
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

describe("GET sound-library", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目 404", async () => {
    expect((await GET(new Request("http://x"), ctx("prj_2"))).status).toBe(404);
  });

  it("只列本项目条目（含停用状态与试听路径），可按层过滤", async () => {
    register("prj_1", "风声");
    register("prj_1", "关门", { layer: "sfx", category: "sfx.door" });
    register("prj_3", "别项目的风");
    const all = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    expect(all.entries.map((e: { title: string }) => e.title).sort()).toEqual(["关门", "风声"]);
    expect(all.entries[0].mediaPath).toMatch(/\.wav$/);
    const sfx = await (await GET(new Request("http://x?layer=sfx"), ctx("prj_1"))).json();
    expect(sfx.entries.map((e: { title: string }) => e.title)).toEqual(["关门"]);
    const bad = await GET(new Request("http://x?layer=voice"), ctx("prj_1"));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("invalid_input");
  });

  it("内置配方列表带安装状态：同配方同版本已登记才算已安装", async () => {
    const recipe = BUILTIN_SOUND_RECIPES[0];
    if (!recipe) throw new Error("no builtin recipe");
    const before = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    expect(before.recipes).toHaveLength(BUILTIN_SOUND_RECIPES.length);
    expect(before.recipes.every((r: { installed: boolean }) => !r.installed)).toBe(true);
    register("prj_1", recipe.id, {
      layer: recipe.layer,
      category: recipe.category,
      source: "procedural",
      recipeId: recipe.id,
      recipeVersion: recipe.version,
    });
    const after = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    const row = after.recipes.find((r: { id: string }) => r.id === recipe.id);
    expect(row).toMatchObject({
      installed: true,
      version: recipe.version,
      titleKey: recipe.titleKey,
    });
    const otherProject = await (await GET(new Request("http://x"), ctx("prj_3"))).json();
    expect(otherProject.recipes.every((r: { installed: boolean }) => !r.installed)).toBe(true);
  });

  it("带回项目的素材选择", async () => {
    const entry = register("prj_1", "风声");
    setProjectSoundChoice(db, projectContext(), {
      targetKind: "scene_bed",
      targetKey: "画室",
      category: "amb.wind",
      entryId: entry.id,
    });
    const body = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0]).toMatchObject({ targetKey: "画室", entryId: entry.id });
  });
});
