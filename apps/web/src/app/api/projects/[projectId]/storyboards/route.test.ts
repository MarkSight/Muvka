import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  findings: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));
vi.mock("@/lib/server/storyboardPlanFindings", () => ({
  collectStoryboardPlanFindings: mocks.findings,
}));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { GET } from "./route";

const ctx = { params: Promise.resolve({ projectId: "prj_1" }) };
let db: MarkArtLandDb;

describe("GET storyboards planFindings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.findings.mockReturnValue([{ code: "x" }]);
  });

  it("按集读取时带上现算的 planFindings", async () => {
    const body = await (await GET(new Request("http://x?scriptEpisodeId=ep_1"), ctx)).json();
    expect(body.planFindings).toEqual([{ code: "x" }]);
    expect(mocks.findings).toHaveBeenCalledWith(db, "prj_1", "ep_1");
  });

  it("不带集或 summary 视图时不算也不带该字段", async () => {
    for (const url of ["http://x", "http://x?scriptEpisodeId=ep_1&view=summary"]) {
      const body = await (await GET(new Request(url), ctx)).json();
      expect(body).not.toHaveProperty("planFindings");
    }
    expect(mocks.findings).not.toHaveBeenCalled();
  });
});
