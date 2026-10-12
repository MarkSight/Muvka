import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MarkArtLandDb, assets, voiceProfiles } from "@markartland/db";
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
import { recordAnchorCandidate } from "@/lib/server/voiceProfileRuntime";
import { POST } from "./route";

const dataRoot = mkdtempSync(join(tmpdir(), "mal-voice-confirm-"));
const ctx = (projectId: string, profileId: string) => ({
  params: Promise.resolve({ projectId, profileId }),
});
const post = (projectId: string, profileId: string, body?: unknown) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    ctx(projectId, profileId),
  );
const GOOD_QA = {
  durationMs: 10_000,
  sampleRateHz: 48_000,
  integratedLufs: -20,
  truePeakDb: -3,
  leadingSilenceMs: 0,
};
let db: MarkArtLandDb;

function addAnchorCandidate(profileId: string, qa = GOOD_QA, projectId = "prj_1") {
  mkdirSync(join(dataRoot, "storage", "audio"), { recursive: true });
  writeFileSync(join(dataRoot, "storage", "audio", `${profileId}.wav`), `anchor ${profileId}`);
  recordAnchorCandidate(db, {
    projectId,
    profileId,
    filePath: `storage/audio/${profileId}.wav`,
    transcript: "锚点转写",
    language: "Chinese",
    qa,
    model: "m",
  });
}

describe("POST voice-profiles/[profileId]/confirm-anchor", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目与别的项目的音色都是 404", async () => {
    const other = seedDraftProfile(db, "prj_3", "别项目");
    addAnchorCandidate(other.id, GOOD_QA, "prj_3");
    expect((await post("prj_2", other.id)).status).toBe(404);
    expect((await post("prj_1", other.id)).status).toBe(404);
    expect(db.select().from(voiceProfiles).where(eq(voiceProfiles.id, other.id)).get()?.state).toBe(
      "draft",
    );
  });

  it("没有待选锚点 404 voice_anchor_missing；质检不合格 400 带具体码", async () => {
    const draft = seedDraftProfile(db, "prj_1", "无候选");
    const missing = await post("prj_1", draft.id);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("voice_anchor_missing");

    const short = seedDraftProfile(db, "prj_1", "太短");
    addAnchorCandidate(short.id, { ...GOOD_QA, durationMs: 1000 });
    const response = await post("prj_1", short.id);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("voice_sample_too_short");
  });

  it("只定锚点：profile 变 ready，不绑定角色", async () => {
    const draft = seedDraftProfile(db, "prj_1", "候选");
    addAnchorCandidate(draft.id);
    const response = await post("prj_1", draft.id);
    expect(response.status).toBe(200);
    expect((await response.json()).profile).toMatchObject({ id: draft.id, state: "ready" });
    expect(
      db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.voiceProfileId,
    ).toBeNull();
  });

  it("带 assetId：定锚点后绑定角色，并停用同批其他草稿（已就绪的不动）", async () => {
    const chosen = seedDraftProfile(db, "prj_1", "候选 1");
    const sibling = seedDraftProfile(db, "prj_1", "候选 2");
    const keeper = seedReadyProfile(db, dataRoot, "prj_1", "已就绪");
    addAnchorCandidate(chosen.id);
    const response = await post("prj_1", chosen.id, {
      assetId: "ast_lin",
      retireSiblingIds: [sibling.id, keeper.id, chosen.id],
    });
    expect(response.status).toBe(200);
    const asset = db.select().from(assets).where(eq(assets.id, "ast_lin")).get();
    expect(asset).toMatchObject({ voiceProfileId: chosen.id, voiceBindState: "succeeded" });
    const state = (id: string) =>
      db.select().from(voiceProfiles).where(eq(voiceProfiles.id, id)).get()?.state;
    expect(state(sibling.id)).toBe("retired");
    expect(state(keeper.id)).toBe("ready");
    expect(state(chosen.id)).toBe("ready");
  });

  it("目标角色已锁定：在定锚点之前就 409 voice_locked，什么都不改", async () => {
    const draft = seedDraftProfile(db, "prj_1", "候选");
    addAnchorCandidate(draft.id);
    db.update(assets)
      .set({ voiceLockedAt: 5, voiceProfileId: seedReadyProfile(db, dataRoot, "prj_1", "旧").id })
      .where(eq(assets.id, "ast_lin"))
      .run();
    const response = await post("prj_1", draft.id, { assetId: "ast_lin" });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("voice_locked");
    expect(db.select().from(voiceProfiles).where(eq(voiceProfiles.id, draft.id)).get()?.state).toBe(
      "draft",
    );
  });

  it("assetId 指向别的项目 404、非角色 400", async () => {
    const draft = seedDraftProfile(db, "prj_1", "候选");
    addAnchorCandidate(draft.id);
    expect((await post("prj_1", draft.id, { assetId: "ast_foreign" })).status).toBe(404);
    expect((await post("prj_1", draft.id, { assetId: "ast_scene" })).status).toBe(400);
  });
});
