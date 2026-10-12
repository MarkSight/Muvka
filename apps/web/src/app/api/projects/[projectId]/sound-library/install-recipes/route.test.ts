import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  createOrReuseActive: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.holder.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { BUILTIN_SOUND_RECIPES } from "@/lib/server/soundLibrary/builtinRecipes";
import { POST } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-install-recipes-"));
const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const post = (projectId: string, body?: unknown) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    ctx(projectId),
  );
let db: MarkArtLandDb;

describe("POST sound-library/install-recipes", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.createOrReuseActive.mockReset();
    mocks.createOrReuseActive.mockReturnValue({
      task: { id: "task_1" },
      reused: false,
    });
  });

  it("别人的项目 404，不建任务", async () => {
    expect((await post("prj_2")).status).toBe(404);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("body 非法 400：未知配方 id 不建任务", async () => {
    const response = await post("prj_1", { recipeIds: ["nope.nope"] });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_input");
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("不带 body：为本项目排一个渲染全部内置配方的任务", async () => {
    const response = await post("prj_1");

    expect(response.status).toBe(200);
    expect((await response.json()).taskIds).toEqual(["task_1"]);
    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "prj_1",
        type: "sound_recipe_render",
        relatedObject: { kind: "sound_library", id: "prj_1" },
        payload: { recipeIds: [] },
      }),
    );
  });

  it("指定配方 id 时只排这些配方", async () => {
    const ids = BUILTIN_SOUND_RECIPES.slice(0, 2).map((recipe) => recipe.id);

    await post("prj_1", { recipeIds: ids });

    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { recipeIds: ids } }),
    );
  });
});
