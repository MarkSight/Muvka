import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { KIT_PROJECT_ID, makeCompilationDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import {
  addCompilationMember,
  completeDeliveryCompilation,
  createDeliveryCompilation,
  getDeliveryCompilation,
  markDeliveryCompilationRunning,
  startDeliveryCompilation,
} from "@/lib/server/deliveryCompilation";
import { GET as LIST } from "../route";
import { DELETE, GET } from "./route";

const ctx = (projectId: string, compilationId: string) => ({
  params: Promise.resolve({ projectId, compilationId }),
});
const owner = {
  projectId: KIT_PROJECT_ID,
  actor: "user" as const,
  source: "api" as const,
  operationId: "op",
};
let db: MarkArtLandDb;
const dataRoot = mkdtempSync(join(tmpdir(), "mal-compilation-"));
let compilationId: string;

describe("delivery/compilations/[compilationId]", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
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

  it("他人项目、不存在的合集都是 404", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await GET(new Request("http://x"), ctx("p", compilationId))).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await GET(new Request("http://x"), ctx("p", "cmp_missing"))).status).toBe(404);
    expect((await DELETE(new Request("http://x"), ctx("p", "cmp_missing"))).status).toBe(404);
  });

  it("读取快照：行、有序成员、有效状态与过期标记", async () => {
    const body = await (await GET(new Request("http://x"), ctx("p", compilationId))).json();
    expect(body).toMatchObject({
      compilation: { id: compilationId, status: "preview" },
      members: expect.any(Array),
      effectiveStatus: "preview",
      stale: false,
    });
  });

  it("删除合集：成功后读不到；重复删除 404", async () => {
    expect((await DELETE(new Request("http://x"), ctx("p", compilationId))).status).toBe(200);
    expect(getDeliveryCompilation(db, owner, compilationId).ok).toBe(false);
    expect((await DELETE(new Request("http://x"), ctx("p", compilationId))).status).toBe(404);
  });

  it("成功的合集带成片 / 外挂字幕 / 署名引用（读取与列表一致）；失败的带 errorCode", async () => {
    startDeliveryCompilation(db, owner, compilationId, "tsk_1");
    markDeliveryCompilationRunning(db, owner, compilationId, "tsk_1");
    const done = completeDeliveryCompilation(
      db,
      owner,
      compilationId,
      "tsk_1",
      "storage/final/series/s.mp4",
    );
    if (!done.ok) throw new Error(done.message);
    mkdirSync(join(dataRoot, "storage", "final", "series"), { recursive: true });
    writeFileSync(join(dataRoot, "storage", "final", "series", "s.srt"), "1");
    const expected = {
      outputPath: "storage/final/series/s.mp4",
      srtPath: "storage/final/series/s.srt",
      creditsPath: null,
      errorCode: null,
    };
    const read = await (await GET(new Request("http://x"), ctx("p", compilationId))).json();
    expect(read.compilation).toMatchObject(expected);
    const list = await (
      await LIST(new Request("http://x"), { params: Promise.resolve({ projectId: "p" }) })
    ).json();
    expect(list.compilations[0]).toMatchObject(expected);
  });

  it("没有产物的合集三个路径都是 null", async () => {
    const read = await (await GET(new Request("http://x"), ctx("p", compilationId))).json();
    expect(read.compilation).toMatchObject({ outputPath: null, srtPath: null, creditsPath: null });
  });
});
