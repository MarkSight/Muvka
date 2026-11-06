import { type MuvkaDb, mediaCandidateSources, mediaCandidates, storyboards } from "@muvka/db";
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
let db: MuvkaDb;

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

describe("GET storyboards 候选血缘 derivation（D-701）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.findings.mockReturnValue([]);
    db.insert(storyboards)
      .values({ id: "sb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
      .run();
    const candidate = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: `storage/images/${id}.png`,
      state: "succeeded",
      createdAt: 1,
      ...extra,
    });
    db.insert(mediaCandidates)
      .values([
        candidate("mcd_native"),
        candidate("mcd_refined", {
          derivationKind: "inpaint",
          derivationParams: "{}",
          derivationKey: "refine:t1",
        }),
      ])
      .run();
    db.insert(mediaCandidateSources)
      .values({
        candidateId: "mcd_refined",
        ordinal: 0,
        projectId: "prj_1",
        role: "base",
        sourceCandidateId: "mcd_native",
        sourceRef: "storage/images/mcd_native.png",
      })
      .run();
  });

  it("衍生候选附 derivation（方式与来源是否仍在），原生候选不带该字段", async () => {
    const body = await (await GET(new Request("http://x"), ctx)).json();
    const byId = new Map(
      (body.mediaCandidates as Array<{ id: string; derivation?: unknown }>).map((row) => [
        row.id,
        row,
      ]),
    );
    expect(byId.get("mcd_native")).not.toHaveProperty("derivation");
    expect(byId.get("mcd_refined")?.derivation).toEqual({
      kind: "inpaint",
      sources: [{ role: "base", sourceCandidateId: "mcd_native", sourceExists: true }],
    });
  });
});
