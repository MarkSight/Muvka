/**
 * 资产列表的候选血缘 `derivation`（图像精修设计 D-701）：衍生候选带血缘读模型，原生候选不带。
 *
 * 跨层：路由 → 真实 sqlite 与 `listCandidateDerivations`。替身：登录态与 serverContext。
 */
import { type MuvkaDb, mediaCandidateSources, mediaCandidates } from "@muvka/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { GET } from "./route";

const ctx = { params: Promise.resolve({ projectId: "prj_1" }) };
let db: MuvkaDb;

describe("GET assets 候选血缘 derivation", () => {
  beforeEach(() => {
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    const candidate = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_lin",
      mediaKind: "image",
      filePath: `storage/images/${id}.png`,
      state: "succeeded",
      createdAt: 1,
      ...extra,
    });
    db.insert(mediaCandidates)
      .values([
        candidate("mcd_native"),
        candidate("mcd_grid", {
          derivationKind: "grid_split",
          derivationParams: "{}",
          derivationKey: "grid:t1:r0c0",
        }),
      ])
      .run();
    db.insert(mediaCandidateSources)
      .values({
        candidateId: "mcd_grid",
        ordinal: 0,
        projectId: "prj_1",
        role: "base",
        sourceCandidateId: "mcd_gone",
        sourceRef: "storage/images/gone.png",
      })
      .run();
  });

  it.each(["http://x", "http://x?scriptEpisodeId=ep_missing"])(
    "衍生候选附 derivation，来源被删时 sourceExists 为 false（%s）",
    async (url) => {
      const body = await (await GET(new Request(url), ctx)).json();
      const rows = body.mediaCandidates as Array<{ id: string; derivation?: unknown }>;
      if (url === "http://x") {
        const byId = new Map(rows.map((row) => [row.id, row]));
        expect(byId.get("mcd_native")).not.toHaveProperty("derivation");
        expect(byId.get("mcd_grid")?.derivation).toEqual({
          kind: "grid_split",
          sources: [{ role: "base", sourceCandidateId: "mcd_gone", sourceExists: false }],
        });
      } else {
        // 分集不含该资产，候选不返回。
        expect(rows).toEqual([]);
      }
    },
  );

  it("summary 视图不读候选", async () => {
    const body = await (await GET(new Request("http://x?view=summary"), ctx)).json();
    expect(body.mediaCandidates).toEqual([]);
  });
});
