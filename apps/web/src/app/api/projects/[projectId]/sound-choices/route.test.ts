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
import { listProjectSoundChoices } from "@/lib/server/dataObjects/projectSoundChoiceCommands";
import {
  registerSoundEntry,
  retireSoundEntry,
} from "@/lib/server/dataObjects/soundLibraryCommands";
import { PUT } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-sound-choice-"));
const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const put = (projectId: string, body: unknown) =>
  PUT(
    new Request("http://x", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId),
  );
let db: MarkArtLandDb;

function register(projectId: string, layer: "ambient" | "music", label: string) {
  const result = registerSoundEntry(db, projectContext(projectId), {
    mediaVersionId: seedAudioVersion(db, dataRoot, `${projectId}_${label}`),
    layer,
    category: layer === "ambient" ? "amb.wind" : "music.suspense",
    source: "user_recorded",
    license: { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

describe("PUT sound-choices", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目 404；body 非法 400", async () => {
    const bed = register("prj_1", "ambient", "bed");
    expect(
      (
        await put("prj_2", {
          action: "set",
          targetKind: "scene_bed",
          targetKey: "画室",
          entryId: bed.id,
        })
      ).status,
    ).toBe(404);
    for (const body of [
      { action: "set", targetKind: "scene_bed", targetKey: "画室" },
      { action: "set", targetKind: "nope", targetKey: "x", entryId: "a" },
      { action: "explode", targetKind: "scene_bed", targetKey: "x" },
      { action: "set", targetKind: "scene_bed", targetKey: "", entryId: "a" },
    ]) {
      const response = await put("prj_1", body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
  });

  it("设置场景床：覆盖写同一目标一行", async () => {
    const a = register("prj_1", "ambient", "a");
    const b = register("prj_1", "ambient", "b");
    for (const entry of [a, b]) {
      const response = await put("prj_1", {
        action: "set",
        targetKind: "scene_bed",
        targetKey: "画室",
        category: "amb.wind",
        entryId: entry.id,
      });
      expect(response.status).toBe(200);
    }
    const choices = listProjectSoundChoices(db, projectContext());
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({ entryId: b.id, disabled: false });
  });

  it("条目属于别的项目 404；层不符 / 已停用 409 invalid_relation 的稳定码", async () => {
    const foreign = register("prj_3", "ambient", "foreign");
    const wrongLayer = register("prj_1", "music", "song");
    const retired = register("prj_1", "ambient", "old");
    retireSoundEntry(db, projectContext(), retired.id);
    const base = { action: "set", targetKind: "scene_bed", targetKey: "画室" };
    expect((await put("prj_1", { ...base, entryId: foreign.id })).status).toBe(404);
    for (const entryId of [wrongLayer.id, retired.id]) {
      const response = await put("prj_1", { ...base, entryId });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_relation");
    }
    expect(listProjectSoundChoices(db, projectContext())).toEqual([]);
  });

  it("配乐可以关闭，场景床不允许关闭", async () => {
    const off = await put("prj_1", {
      action: "off",
      targetKind: "episode_music",
      targetKey: "ep_1",
    });
    expect(off.status).toBe(200);
    expect(listProjectSoundChoices(db, projectContext())[0]).toMatchObject({
      targetKind: "episode_music",
      entryId: null,
      disabled: true,
    });
    const bed = await put("prj_1", { action: "off", targetKind: "scene_bed", targetKey: "画室" });
    expect(bed.status).toBe(400);
    expect((await bed.json()).error).toBe("scene_bed_cannot_be_disabled");
  });

  it("clear 回到自动挑选，没有选择时也成功", async () => {
    const song = register("prj_1", "music", "song");
    await put("prj_1", {
      action: "set",
      targetKind: "episode_music",
      targetKey: "ep_1",
      entryId: song.id,
    });
    const cleared = await put("prj_1", {
      action: "clear",
      targetKind: "episode_music",
      targetKey: "ep_1",
    });
    expect(cleared.status).toBe(200);
    expect(listProjectSoundChoices(db, projectContext())).toEqual([]);
    expect(
      (await put("prj_1", { action: "clear", targetKind: "episode_music", targetKey: "ep_1" }))
        .status,
    ).toBe(200);
  });
});
