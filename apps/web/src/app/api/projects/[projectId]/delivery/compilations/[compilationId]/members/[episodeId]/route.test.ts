import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { KIT_PROJECT_ID, makeCompilationDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { addCompilationMember, createDeliveryCompilation } from "@/lib/server/deliveryCompilation";
import { DELETE } from "./route";

const ctx = (projectId: string, compilationId: string, episodeId: string) => ({
  params: Promise.resolve({ projectId, compilationId, episodeId }),
});
const owner = {
  projectId: KIT_PROJECT_ID,
  actor: "user" as const,
  source: "api" as const,
  operationId: "op",
};
let db: MarkArtLandDb;
let compilationId: string;

describe("DELETE delivery/compilations/[compilationId]/members/[episodeId]", () => {
  beforeEach(() => {
    const kit = makeCompilationDb();
    db = kit.db;
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
    const created = createDeliveryCompilation(db, owner, {
      compilationKey: "k",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    compilationId = created.value.compilation.id;
    for (const episode of kit.episodes)
      addCompilationMember(db, owner, compilationId, {
        scriptEpisodeId: episode.id,
        timelineId: episode.timelineId,
      });
  });

  it("他人项目 404；不在合集内的剧集 404", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await DELETE(new Request("http://x"), ctx("p", compilationId, "e1"))).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await DELETE(new Request("http://x"), ctx("p", compilationId, "e9"))).status).toBe(404);
  });

  it("移除后顺序重新连续", async () => {
    const response = await DELETE(new Request("http://x"), ctx("p", compilationId, "e1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(
      body.members.map((m: { scriptEpisodeId: string; ord: number }) => [m.scriptEpisodeId, m.ord]),
    ).toEqual([["e2", 0]]);
  });
});
