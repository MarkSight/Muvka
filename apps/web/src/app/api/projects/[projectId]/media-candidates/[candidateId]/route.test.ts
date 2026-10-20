/** 真实鉴权与 SQLite 删除链路；仅替换会话和数据库上下文，不访问用户 Data Root。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "candidate-delete-"));
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});
const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
const {
  createDb,
  runMigrations,
  users,
  projects,
  assets,
  derivedAssets,
  storyboards,
  imageFlows,
  mediaCandidates,
  resolveDataPath,
  agentSessions,
} = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
const route = await import("./route");
const { recordMediaCandidate, ensureMediaCandidatesBackfilled } = await import(
  "@/lib/server/mediaCandidates"
);
const { recoverLegacyAssetMediaFromSessionSnapshots } = await import(
  "@/lib/server/legacyAssetMediaRecovery"
);
runMigrations(db);
db.insert(users)
  .values([
    { id: "u1", name: "one", passwordHash: "test", createdAt: 1 },
    { id: "u2", name: "two", passwordHash: "test", createdAt: 1 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "p1", userId: "u1", name: "mine", createdAt: 1, updatedAt: 1 },
    { id: "p2", userId: "u2", name: "other", createdAt: 1, updatedAt: 1 },
  ])
  .run();
let nextId = 0;

/** 每个场景独占目标，隔离镜像与启动回填。 */
function seed(
  targetKind: "asset" | "derived_asset" | "storyboard" | "image_flow" = "asset",
  projectId = "p1",
  selected = false,
) {
  const id = `ast_delete_${++nextId}`;
  db.insert(assets)
    .values({ id, projectId, type: "character", name: id, createdAt: 1, updatedAt: 1 })
    .run();
  if (targetKind === "derived_asset")
    db.insert(derivedAssets)
      .values({ id, projectId, baseAssetId: id, kind: "pose", name: id, createdAt: 1 })
      .run();
  if (targetKind === "storyboard")
    db.insert(storyboards).values({ id, projectId, order: 0, createdAt: 1, updatedAt: 1 }).run();
  if (targetKind === "image_flow")
    db.insert(imageFlows)
      .values({ id, projectId, prompt: "test", model: "test", createdAt: 1 })
      .run();
  return recordMediaCandidate(db, {
    projectId,
    targetKind,
    targetId: id,
    mediaKind: "image",
    filePath: `storage/images/${id}.png`,
    state: "succeeded",
    select: selected,
  });
}

/** unknown 请求体用于验证客户端不能用字符串伪造确认。 */
function remove(candidateId: string, projectId = "p1", body: unknown = { confirmed: true }) {
  return route.DELETE(
    new Request("http://localhost/api", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, candidateId }) },
  );
}

/** 无行表示候选已删除，不依赖目标镜像推断。 */
function row(id: string) {
  return db.select().from(mediaCandidates).where(eq(mediaCandidates.id, id)).get();
}

describe("候选图片删除", () => {
  it("删除引用保留磁盘字节，事务失败时保留当前图片与候选", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed("asset", "p1", true);
    const path = resolveDataPath(c.filePath as string);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture image bytes");
    db.$client.exec(
      "CREATE TRIGGER reject_candidate_delete BEFORE DELETE ON media_candidates BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    );
    try {
      await expect(remove(c.id)).rejects.toThrow();
      expect(row(c.id)?.selected).toBe(true);
      expect(
        db.select().from(assets).where(eq(assets.id, c.targetId)).get()?.generatedImagePath,
      ).toBe(c.filePath);
    } finally {
      db.$client.exec("DROP TRIGGER reject_candidate_delete");
    }
    expect((await remove(c.id)).status).toBe(200);
    expect(existsSync(path)).toBe(true);
  });

  it("删除用户采用图片后，历史聊天快照与启动回填都不得恢复它", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed("asset", "p1", true);
    const path = resolveDataPath(c.filePath as string);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture image bytes");
    db.insert(agentSessions)
      .values({
        id: "session-deleted-image",
        projectId: "p1",
        systemPrompt: "",
        messages: [
          {
            role: "tool",
            content: JSON.stringify({
              id: c.targetId,
              projectId: "p1",
              generatedImagePath: c.filePath,
              generationState: "succeeded",
            }),
          },
        ],
        model: "test",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    await remove(c.id);
    expect(recoverLegacyAssetMediaFromSessionSnapshots(db)).toBe(0);
    ensureMediaCandidatesBackfilled(db);
    expect(row(c.id)).toBeUndefined();
    expect(
      db.select().from(assets).where(eq(assets.id, c.targetId)).get()?.generatedImagePath,
    ).toBeNull();
    expect(existsSync(path)).toBe(true);
  });
  it("删除未采用图片只移除该候选，保留当前版本", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const current = seed("asset", "p1", true);
    const extra = recordMediaCandidate(db, {
      projectId: "p1",
      targetKind: "asset",
      targetId: current.targetId,
      mediaKind: "image",
      filePath: "storage/images/extra.png",
      state: "succeeded",
      select: false,
    });
    expect((await remove(extra.id)).status).toBe(200);
    expect(row(extra.id)).toBeUndefined();
    expect(row(current.id)?.selected).toBe(true);
    expect(
      db.select().from(assets).where(eq(assets.id, current.targetId)).get()?.generatedImagePath,
    ).toBe(current.filePath);
  });

  it.each(["asset", "derived_asset", "storyboard", "image_flow"] as const)(
    "删除已采用%s图片清空镜像，不自动改选且回填不复活",
    async (kind) => {
      mocks.currentUserId.mockResolvedValue("u1");
      const current = seed(kind, "p1", true);
      const sibling = recordMediaCandidate(db, {
        projectId: "p1",
        targetKind: kind,
        targetId: current.targetId,
        mediaKind: "image",
        filePath: "storage/images/sibling.png",
        state: "succeeded",
        select: false,
      });
      expect(await (await remove(current.id)).json()).toEqual({ deleted: true });
      expect(row(current.id)).toBeUndefined();
      expect(row(sibling.id)?.selected).toBe(false);
      const table =
        kind === "asset"
          ? assets
          : kind === "derived_asset"
            ? derivedAssets
            : kind === "storyboard"
              ? storyboards
              : imageFlows;
      const target = db
        .select()
        .from(table)
        .where(eq(table.id, current.targetId))
        .get() as unknown as Record<string, unknown>;
      expect(
        target[
          kind === "storyboard"
            ? "imagePath"
            : kind === "image_flow"
              ? "resultImagePath"
              : "generatedImagePath"
        ],
      ).toBeNull();
      ensureMediaCandidatesBackfilled(db);
      expect(
        db
          .select()
          .from(mediaCandidates)
          .all()
          .some((c) => c.targetId === current.targetId && c.selected),
      ).toBe(false);
    },
  );

  it("无确认、字符串确认、额外字段均拒绝且不删", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed();
    for (const body of [
      {},
      { confirmed: false },
      { confirmed: "true" },
      { confirmed: true, projectId: "p2" },
    ])
      expect((await remove(c.id, "p1", body)).status).toBe(400);
    expect(row(c.id)).toBeDefined();
  });

  it("拒绝未登录、他人项目和跨项目候选", async () => {
    const c = seed("asset", "p2");
    mocks.currentUserId.mockResolvedValue(null);
    expect((await remove(c.id, "p2")).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u1");
    expect((await remove(c.id, "p2")).status).toBe(404);
    expect((await remove(c.id, "p1")).status).toBe(404);
    expect(row(c.id)).toBeDefined();
  });

  it.each(["generating", "queued", "remote_pending"])("拒绝删除%s候选", async (state) => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed();
    db.update(mediaCandidates).set({ state }).where(eq(mediaCandidates.id, c.id)).run();
    expect((await remove(c.id)).status).toBe(409);
    expect(row(c.id)).toBeDefined();
  });

  it("拒绝非图片、未知目标；重复删除无副作用", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed();
    db.update(mediaCandidates)
      .set({ mediaKind: "audio" })
      .where(eq(mediaCandidates.id, c.id))
      .run();
    expect((await remove(c.id)).status).toBe(409);
    db.update(mediaCandidates)
      .set({ mediaKind: "image", targetKind: "unknown" })
      .where(eq(mediaCandidates.id, c.id))
      .run();
    expect((await remove(c.id)).status).toBe(409);
    db.update(mediaCandidates)
      .set({ targetKind: "asset" })
      .where(eq(mediaCandidates.id, c.id))
      .run();
    expect((await remove(c.id)).status).toBe(200);
    expect((await remove(c.id)).status).toBe(404);
  });

  it("清空当前图片时保留新一轮生成状态和独立上传参考图", async () => {
    mocks.currentUserId.mockResolvedValue("u1");
    const c = seed("asset", "p1", true);
    db.update(assets)
      .set({ generationState: "generating", referenceImagePath: "storage/images/upload.png" })
      .where(eq(assets.id, c.targetId))
      .run();
    await remove(c.id);
    expect(db.select().from(assets).where(eq(assets.id, c.targetId)).get()).toMatchObject({
      generatedImagePath: null,
      generationState: "generating",
      referenceImagePath: "storage/images/upload.png",
    });
  });
});
