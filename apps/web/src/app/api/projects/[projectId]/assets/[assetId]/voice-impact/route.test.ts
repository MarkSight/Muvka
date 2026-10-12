import type { MarkArtLandDb } from "@markartland/db";
import { storyboards } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { GET } from "./route";

const ctx = (projectId: string, assetId: string) => ({
  params: Promise.resolve({ projectId, assetId }),
});
let db: MarkArtLandDb;

function shot(id: string, projectId: string, lines: string[], audioPath: string | null) {
  db.insert(storyboards)
    .values({
      id,
      projectId,
      audioPath,
      order: 0,
      videoDesc: {
        dialogue: lines.map((characterAssetId) => ({ characterAssetId, line: "话" })),
      },
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
}

describe("GET assets/[assetId]/voice-impact", () => {
  beforeEach(() => {
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("别人的项目与别的项目的角色都是 404", async () => {
    expect((await GET(new Request("http://x"), ctx("prj_2", "ast_lin"))).status).toBe(404);
    expect((await GET(new Request("http://x"), ctx("prj_1", "ast_foreign"))).status).toBe(404);
  });

  it("只数已合成配音的镜头里该角色的台词句数", async () => {
    shot("sb_1", "prj_1", ["ast_lin", "ast_zhou", "ast_lin"], "storage/audio/a.wav");
    shot("sb_2", "prj_1", ["ast_lin"], null);
    shot("sb_3", "prj_3", ["ast_lin"], "storage/audio/b.wav");
    const body = await (await GET(new Request("http://x"), ctx("prj_1", "ast_lin"))).json();
    expect(body).toEqual({ lineCount: 2, shotCount: 1 });
  });
});
