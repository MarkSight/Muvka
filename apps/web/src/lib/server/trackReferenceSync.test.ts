import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  projects,
  providerConfigs,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createTrack, replaceTrackReferences } from "./dataObjects/trackCommands";
import { encodeModelRef } from "./llm";
import { computeTrackReferences, syncTrackReferences } from "./trackReferenceSync";
import { registerWorkers } from "./workers";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "p", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(storyboards)
    .values([{ id: "stb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 }])
    .run();
  db.insert(assets)
    .values(
      ["ast_a", "ast_b"].map((id) => ({
        id,
        projectId: "prj_1",
        type: "character",
        name: id,
        createdAt: 1,
        updatedAt: 1,
      })),
    )
    .run();
  const ctx = { projectId: "prj_1", actor: "user" as const, source: "api" as const };
  createTrack(db, { ...ctx, operationId: "op_c" }, { id: "trk_1", order: 0 });
  db.insert(videoTrackStoryboards)
    .values({
      id: "vts_1",
      projectId: "prj_1",
      videoTrackId: "trk_1",
      storyboardId: "stb_1",
      order: 0,
    })
    .run();
  return db;
}

const link = (db: ReturnType<typeof fixture>, assetId: string, order: number) =>
  db
    .insert(storyboardAssets)
    .values({
      id: `sba_${assetId}`,
      projectId: "prj_1",
      storyboardId: "stb_1",
      assetId,
      assetKind: "asset",
      order,
    })
    .run();

const stored = (db: ReturnType<typeof fixture>) =>
  db
    .select({
      sourceKind: videoTrackReferences.sourceKind,
      sourceId: videoTrackReferences.sourceId,
      role: videoTrackReferences.role,
    })
    .from(videoTrackReferences)
    .where(eq(videoTrackReferences.videoTrackId, "trk_1"))
    .orderBy(asc(videoTrackReferences.order))
    .all();

describe("syncTrackReferences", () => {
  it("提示词生成后再采用分镜图，提交时 first_frame 参考被补上", () => {
    const db = fixture();
    link(db, "ast_a", 0);
    // 提示词生成时分镜还没有图：只有资产参考
    expect(syncTrackReferences(db, "prj_1", "trk_1").changed).toBe(true);
    expect(stored(db)).toEqual([
      { sourceKind: "asset", sourceId: "ast_a", role: "reference_image" },
    ]);
    // 之后采用分镜图
    db.update(storyboards)
      .set({ imagePath: "storage/stb_1.png" })
      .where(eq(storyboards.id, "stb_1"))
      .run();
    expect(syncTrackReferences(db, "prj_1", "trk_1").changed).toBe(true);
    expect(stored(db)).toEqual([
      { sourceKind: "storyboard_image", sourceId: "stb_1", role: "first_frame" },
      { sourceKind: "asset", sourceId: "ast_a", role: "reference_image" },
    ]);
  });

  it("分镜挂接减少后轨道参考同步减少", () => {
    const db = fixture();
    link(db, "ast_a", 0);
    link(db, "ast_b", 1);
    syncTrackReferences(db, "prj_1", "trk_1");
    expect(stored(db).map((ref) => ref.sourceId)).toEqual(["ast_a", "ast_b"]);
    db.delete(storyboardAssets).where(eq(storyboardAssets.assetId, "ast_b")).run();
    syncTrackReferences(db, "prj_1", "trk_1");
    expect(stored(db).map((ref) => ref.sourceId)).toEqual(["ast_a"]);
  });

  it("内容不变不写库，音频绑定保留", () => {
    const db = fixture();
    db.insert(assets)
      .values({
        id: "aud_1",
        projectId: "prj_1",
        type: "audio",
        name: "v",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    link(db, "ast_a", 0);
    replaceTrackReferences(
      db,
      { projectId: "prj_1", actor: "user", source: "api", operationId: "op_a" },
      "trk_1",
      [{ sourceKind: "audio", sourceId: "aud_1", role: "voice" }],
    );
    expect(syncTrackReferences(db, "prj_1", "trk_1").changed).toBe(true);
    const before = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(stored(db)[0]).toEqual({ sourceKind: "audio", sourceId: "aud_1", role: "voice" });
    expect(syncTrackReferences(db, "prj_1", "trk_1").changed).toBe(false);
    const after = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(after?.updatedAt).toBe(before?.updatedAt);
  });

  it("没有分镜的轨不改动", () => {
    const db = fixture();
    db.delete(videoTrackStoryboards).run();
    expect(computeTrackReferences(db, "prj_1", "trk_1")).toBeNull();
  });
});

describe("buildTrackVideoPrompt 与 computeTrackReferences 同口径", () => {
  it("对同一轨道产出相同参考（音频绑定、首尾帧、基础与派生资产）", async () => {
    const db = fixture();
    db.insert(users)
      .values({
        id: "usr_1",
        name: "User",
        passwordHash: "hash",
        locale: "en",
        createdAt: 1,
      })
      .onConflictDoNothing()
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pcf_generic-video",
        providerId: "generic-video",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: "fixture-key", baseUrl: "http://fake.provider.test" },
        enabledModels: [],
      })
      .run();
    db.insert(storyboards)
      .values({ id: "stb_2", projectId: "prj_1", order: 1, createdAt: 1, updatedAt: 1 })
      .run();
    db.update(storyboards)
      .set({ imagePath: "storage/stb_1.png" })
      .where(eq(storyboards.id, "stb_1"))
      .run();
    db.update(storyboards)
      .set({ imagePath: "storage/stb_2.png" })
      .where(eq(storyboards.id, "stb_2"))
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: "vts_2",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        storyboardId: "stb_2",
        order: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_a",
        kind: "pose",
        name: "pose",
        createdAt: 1,
      })
      .run();
    link(db, "ast_a", 0);
    db.insert(storyboardAssets)
      .values([
        {
          id: "sba_drv",
          projectId: "prj_1",
          storyboardId: "stb_2",
          assetId: "drv_1",
          assetKind: "derived_asset",
          order: 0,
        },
        {
          id: "sba_b2",
          projectId: "prj_1",
          storyboardId: "stb_2",
          assetId: "ast_b",
          assetKind: "asset",
          order: 1,
        },
      ])
      .run();
    db.insert(assets)
      .values({
        id: "aud_1",
        projectId: "prj_1",
        type: "audio",
        name: "v",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    replaceTrackReferences(
      db,
      { projectId: "prj_1", actor: "user", source: "api", operationId: "op_aud" },
      "trk_1",
      [{ sourceKind: "audio", sourceId: "aud_1", role: "voice" }],
    );
    const expected = computeTrackReferences(db, "prj_1", "trk_1");
    expect(expected).toEqual([
      { sourceKind: "audio", sourceId: "aud_1", role: "voice" },
      { sourceKind: "storyboard_image", sourceId: "stb_1", role: "first_frame" },
      { sourceKind: "storyboard_image", sourceId: "stb_2", role: "last_frame" },
      { sourceKind: "asset", sourceId: "ast_a", role: "reference_image" },
      { sourceKind: "derived_asset", sourceId: "drv_1", role: "reference_image" },
      { sourceKind: "asset", sourceId: "ast_b", role: "reference_image" },
    ]);

    // 经注册表拿到真实的提示词 worker；它只用到 taskCenter.registerWorker。
    const workers = new Map<
      string,
      (task: TaskRow, signal: AbortSignal, controls: unknown) => Promise<unknown>
    >();
    registerWorkers(db, {
      registerWorker: (
        type: string,
        worker: (task: TaskRow, signal: AbortSignal, controls: unknown) => Promise<unknown>,
      ) => {
        workers.set(type, worker);
      },
    } as never);
    const worker = workers.get("video_prompt_generation");
    expect(worker).toBeDefined();
    await worker?.(
      {
        id: "task_prompt",
        projectId: "prj_1",
        type: "video_prompt_generation",
        state: "running",
        payload: {},
        relatedObject: { kind: "video_track", id: "trk_1" },
        model: encodeModelRef("generic-video", "seedance-2-0"),
        description: "prompt",
        createdAt: 1,
      } as unknown as TaskRow,
      new AbortController().signal,
      { releaseSchedulingSlot: () => undefined },
    );

    expect(stored(db)).toEqual(expected);
  });
});
