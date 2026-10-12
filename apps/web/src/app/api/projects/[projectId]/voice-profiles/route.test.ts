import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets } from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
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
import { GET } from "./route";

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const dataRoot = mkdtempSync(join(tmpdir(), "mal-voice-list-"));
let db: MarkArtLandDb;

describe("GET voice-profiles", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("未登录、别人的项目都按不存在处理", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await GET(new Request("http://x"), ctx("prj_1"))).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect((await GET(new Request("http://x"), ctx("prj_2"))).status).toBe(404);
  });

  it("只列本项目的音色，带绑定、锁定、旁白与试听信息", async () => {
    const ready = seedReadyProfile(db, dataRoot, "prj_1", "林晚 · 设计 1");
    const draft = seedDraftProfile(db, "prj_1", "林晚 · 设计 2");
    seedReadyProfile(db, dataRoot, "prj_3", "别项目音色");
    db.update(assets)
      .set({ voiceProfileId: ready.id, voiceLockedAt: 5, voiceBindState: "succeeded" })
      .where(eq(assets.id, "ast_lin"))
      .run();
    recordAnchorCandidate(db, {
      projectId: "prj_1",
      profileId: draft.id,
      filePath: "storage/audio/cand.wav",
      transcript: "转写",
      language: "Chinese",
      qa: null,
      model: "m",
    });
    recordAnchorCandidate(db, {
      projectId: "prj_1",
      profileId: draft.id,
      filePath: "storage/audio/aud.wav",
      transcript: "试听",
      language: "Chinese",
      qa: null,
      model: "m",
      kind: "audition",
    });

    const body = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    expect(body.profiles.map((p: { id: string }) => p.id).sort()).toEqual(
      [ready.id, draft.id].sort(),
    );
    const readyView = body.profiles.find((p: { id: string }) => p.id === ready.id);
    expect(readyView.anchorPath).toMatch(/\.wav$/);
    expect(readyView.boundAssetId).toBe("ast_lin");
    expect(readyView.locked).toBe(true);
    const draftView = body.profiles.find((p: { id: string }) => p.id === draft.id);
    expect(draftView.candidates.map((c: { kind: string }) => c.kind).sort()).toEqual([
      "anchor",
      "audition",
    ]);
    expect(body.narratorVoiceProfileId).toBeNull();
  });
});

describe("GET voice-profiles assetId", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("草稿音色按「角色名 · 」前缀带上所属角色 assetId，对不上为 null", async () => {
    const mine = seedDraftProfile(db, "prj_1", "林晚 · 设计 1");
    const stray = seedDraftProfile(db, "prj_1", "无名 · 设计 1");
    const body = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    const byId = (id: string) => body.profiles.find((p: { id: string }) => p.id === id);
    expect(byId(mine.id).assetId).toBe("ast_lin");
    expect(byId(stray.id).assetId).toBeNull();
  });
});
