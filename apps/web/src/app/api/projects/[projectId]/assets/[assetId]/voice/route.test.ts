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

const dataRoot = mkdtempSync(join(tmpdir(), "mal-asset-voice-"));
const ctx = (projectId: string, assetId: string) => ({
  params: Promise.resolve({ projectId, assetId }),
});
const put = (projectId: string, assetId: string, body: unknown) =>
  PUT(
    new Request("http://x", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId, assetId),
  );
let db: MarkArtLandDb;
const asset = (id: string) => db.select().from(assets).where(eq(assets.id, id)).get();

describe("PUT assets/[assetId]/voice", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目 404；别的项目的角色 404；非角色资产 400；动作非法 400", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "A");
    expect((await put("prj_2", "ast_lin", { action: "unbind" })).status).toBe(404);
    expect(
      (await put("prj_1", "ast_foreign", { action: "bind", profileId: profile.id })).status,
    ).toBe(404);
    expect(
      (await put("prj_1", "ast_scene", { action: "bind", profileId: profile.id })).status,
    ).toBe(400);
    const invalid = await put("prj_1", "ast_lin", { action: "dance" });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe("invalid_input");
  });

  it("绑定就绪音色：写 voiceProfileId 并置 succeeded；重复绑定同一个是幂等的", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "A");
    const response = await put("prj_1", "ast_lin", { action: "bind", profileId: profile.id });
    expect(response.status).toBe(200);
    expect((await response.json()).asset).toMatchObject({
      id: "ast_lin",
      voiceProfileId: profile.id,
      locked: false,
    });
    expect(asset("ast_lin")).toMatchObject({
      voiceProfileId: profile.id,
      voiceBindState: "succeeded",
    });
    expect((await put("prj_1", "ast_lin", { action: "bind", profileId: profile.id })).status).toBe(
      200,
    );
  });

  it("草稿、停用、别的项目的音色不能绑定", async () => {
    const draft = seedDraftProfile(db, "prj_1", "草稿");
    const notReady = await put("prj_1", "ast_lin", { action: "bind", profileId: draft.id });
    expect(notReady.status).toBe(409);
    expect((await notReady.json()).error).toBe("voice_profile_not_ready");
    const foreign = seedReadyProfile(db, dataRoot, "prj_3", "别项目");
    expect((await put("prj_1", "ast_lin", { action: "bind", profileId: foreign.id })).status).toBe(
      404,
    );
    expect(asset("ast_lin")?.voiceProfileId).toBeNull();
  });

  it("一个音色只属于一个角色：被别的角色占用 409 voice_profile_in_use", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "A");
    await put("prj_1", "ast_lin", { action: "bind", profileId: profile.id });
    const response = await put("prj_1", "ast_zhou", { action: "bind", profileId: profile.id });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("voice_profile_in_use");
    expect(asset("ast_zhou")?.voiceProfileId).toBeNull();
  });

  it("旁白占用的音色也不能绑给角色", async () => {
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "旁白");
    db.update(projects)
      .set({ narratorVoiceProfileId: profile.id })
      .where(eq(projects.id, "prj_1"))
      .run();
    const response = await put("prj_1", "ast_lin", { action: "bind", profileId: profile.id });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("voice_profile_in_use");
  });

  it("锁定后不能换绑也不能解绑，解锁后恢复", async () => {
    const a = seedReadyProfile(db, dataRoot, "prj_1", "A");
    const b = seedReadyProfile(db, dataRoot, "prj_1", "B");
    await put("prj_1", "ast_lin", { action: "bind", profileId: a.id });
    const locked = await put("prj_1", "ast_lin", { action: "lock" });
    expect(locked.status).toBe(200);
    expect((await locked.json()).asset.locked).toBe(true);
    for (const body of [{ action: "bind", profileId: b.id }, { action: "unbind" }]) {
      const response = await put("prj_1", "ast_lin", body);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe("voice_locked");
    }
    expect(asset("ast_lin")?.voiceProfileId).toBe(a.id);
    expect((await put("prj_1", "ast_lin", { action: "unlock" })).status).toBe(200);
    expect(asset("ast_lin")?.voiceLockedAt).toBeNull();
    expect((await put("prj_1", "ast_lin", { action: "bind", profileId: b.id })).status).toBe(200);
  });

  it("没有音色就不能锁定；解绑把状态回到 idle", async () => {
    const response = await put("prj_1", "ast_lin", { action: "lock" });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("voice_not_bound");
    const profile = seedReadyProfile(db, dataRoot, "prj_1", "A");
    await put("prj_1", "ast_lin", { action: "bind", profileId: profile.id });
    expect((await put("prj_1", "ast_lin", { action: "unbind" })).status).toBe(200);
    expect(asset("ast_lin")).toMatchObject({ voiceProfileId: null, voiceBindState: "idle" });
  });
});
