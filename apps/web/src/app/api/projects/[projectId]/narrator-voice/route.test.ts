import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MarkArtLandDb, assets, projects } from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import {
  makeRouteKitDb,
  seedDraftProfile,
  seedReadyProfile,
} from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { PUT } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-narrator-"));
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
const narrator = (projectId = "prj_1") =>
  db.select().from(projects).where(eq(projects.id, projectId)).get()?.narratorVoiceProfileId;

describe("PUT narrator-voice", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目 404；body 非法 400", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "旁白");
    expect((await put("prj_2", { voiceProfileId: profile.id })).status).toBe(404);
    const invalid = await put("prj_1", { voiceProfileId: 3 });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe("invalid_input");
  });

  it("设置本项目就绪音色；null 清空；重复设置幂等", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "旁白");
    const response = await put("prj_1", { voiceProfileId: profile.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ narratorVoiceProfileId: profile.id });
    expect(narrator()).toBe(profile.id);
    expect((await put("prj_1", { voiceProfileId: profile.id })).status).toBe(200);
    expect(await (await put("prj_1", { voiceProfileId: null })).json()).toEqual({
      narratorVoiceProfileId: null,
    });
    expect(narrator()).toBeNull();
  });

  it("草稿 409 voice_profile_not_ready；别的项目的音色 404", async () => {
    const draft = seedDraftProfile(db, "prj_1", "草稿");
    const notReady = await put("prj_1", { voiceProfileId: draft.id });
    expect(notReady.status).toBe(409);
    expect((await notReady.json()).error).toBe("voice_profile_not_ready");
    const foreign = seedReadyProfile(db, dataRoot, "prj_3", "别项目");
    expect((await put("prj_1", { voiceProfileId: foreign.id })).status).toBe(404);
    expect(narrator()).toBeNull();
  });

  it("已绑给角色的音色不能当旁白 409 voice_profile_in_use", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "A");
    db.update(assets).set({ voiceProfileId: profile.id }).where(eq(assets.id, "ast_lin")).run();
    const response = await put("prj_1", { voiceProfileId: profile.id });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("voice_profile_in_use");
    expect(narrator()).toBeNull();
  });
});
