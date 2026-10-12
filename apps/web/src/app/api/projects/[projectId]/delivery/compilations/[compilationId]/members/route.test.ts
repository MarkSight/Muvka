import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import {
  KIT_PROJECT_ID,
  makeCompilationDb,
  seedDeliveredEpisode,
} from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { createDeliveryCompilation } from "@/lib/server/deliveryCompilation";
import { POST, PUT } from "./route";

const ctx = (projectId: string, compilationId: string) => ({
  params: Promise.resolve({ projectId, compilationId }),
});
const owner = {
  projectId: KIT_PROJECT_ID,
  actor: "user" as const,
  source: "api" as const,
  operationId: "op",
};
const send = (method: "POST" | "PUT", body: unknown, projectId = "p", id = compilationId) =>
  (method === "POST" ? POST : PUT)(
    new Request("http://x", {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId, id),
  );
let db: MarkArtLandDb;
let compilationId: string;
let episodes: ReturnType<typeof makeCompilationDb>["episodes"];

describe("delivery/compilations/[compilationId]/members", () => {
  beforeEach(() => {
    ({ db, episodes } = makeCompilationDb());
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
    const created = createDeliveryCompilation(db, owner, {
      compilationKey: "k",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    compilationId = created.value.compilation.id;
  });

  const member = (index: number) => ({
    scriptEpisodeId: episodes[index]?.id,
    timelineId: episodes[index]?.timelineId,
  });

  it("他人项目、不存在的合集 404；body 非法 400", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await send("POST", member(0))).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await send("POST", member(0), "p", "cmp_missing")).status).toBe(404);
    expect((await send("POST", { scriptEpisodeId: "e1" })).status).toBe(400);
    expect((await send("POST", { ...member(0), extra: 1 })).status).toBe(400);
    expect((await send("PUT", { episodeIds: "e1" })).status).toBe(400);
  });

  it("追加成员：返回快照；同一集再加 409；不满足资格（草稿时间线）被拒", async () => {
    const added = await send("POST", member(0));
    expect(added.status).toBe(200);
    expect(
      (await added.json()).members.map((m: { scriptEpisodeId: string }) => m.scriptEpisodeId),
    ).toEqual(["e1"]);
    const dup = await send("POST", member(0));
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toBe("already_exists");
    const draft = seedDeliveredEpisode(db, 3, { draft: true });
    const refused = await send("POST", { scriptEpisodeId: draft.id, timelineId: draft.timelineId });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it("重排：必须恰好是当前成员的排列", async () => {
    await send("POST", member(0));
    await send("POST", member(1));
    const reordered = await send("PUT", { episodeIds: ["e2", "e1"] });
    expect(reordered.status).toBe(200);
    expect(
      (await reordered.json()).members.map((m: { scriptEpisodeId: string }) => m.scriptEpisodeId),
    ).toEqual(["e2", "e1"]);
    const bad = await send("PUT", { episodeIds: ["e2"] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("invalid_input");
  });
});
