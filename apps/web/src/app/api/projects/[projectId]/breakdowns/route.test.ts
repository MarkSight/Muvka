/**
 * 拉片路由（D-807）：创建的输入与范围校验、探测失败映射、任务创建与挂接、读取、删除、继续、台词重试与「作为参考」。
 *
 * 跨层：真实路由 → 真实 SQLite（全量迁移）→ 真实拉片命令 owner 与真实任务中心（不启动调度）。
 * 替身：登录会话、媒体探测（不跑 ffprobe）与识别模型解析；不访问任何真实服务。
 * Data Root 指到 `CALLIOPE_TEMP_ROOT` 或 R: 下的任务目录，删除用例会真的删中间产物目录。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  probeDeliveryMedia: vi.fn(),
  resolveProvider: vi.fn(),
}));

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E03-breakdown-routes";
mkdirSync(tempBase, { recursive: true });
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;

vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/deliveryMediaProbe", () => ({
  probeDeliveryMedia: mocks.probeDeliveryMedia,
}));
vi.mock("@/lib/server/workers", () => ({ resolveJobProviderForOwner: mocks.resolveProvider }));

const {
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  referenceBreakdownShots,
  referenceBreakdowns,
  runMigrations,
  storyboards,
  tasks,
  users,
} = await import("@muvka/db");
const { TaskCenter } = await import("@muvka/tasks");
const { eq } = await import("drizzle-orm");
const { materializeBreakdownShots, setBreakdownDialogue } = await import(
  "@/lib/server/dataObjects/referenceBreakdownCommands"
);

const db = createDb(":memory:");
runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
const taskCenter = new TaskCenter(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db, taskCenter }) }));

const { GET, POST } = await import("./route");
const { GET: GET_ONE, DELETE } = await import("./[breakdownId]/route");
const { POST: RESUME } = await import("./[breakdownId]/resume/route");
const { POST: DIALOGUE } = await import("./[breakdownId]/dialogue/route");
const { POST: APPLY } = await import("./[breakdownId]/apply/route");

afterAll(() => {
  delete process.env.MUVKA_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const one = (projectId: string, breakdownId: string) => ({
  params: Promise.resolve({ projectId, breakdownId }),
});
const post = (body: unknown) =>
  new Request("http://x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function probeOk(overrides: { durationSec?: number; video?: boolean; audio?: boolean } = {}) {
  return {
    status: "available",
    cached: false,
    facts: {
      durationSec: overrides.durationSec ?? 60,
      video: { present: overrides.video ?? true, resolution: { width: 1280, height: 720 } },
      audio: { present: overrides.audio ?? true },
    },
  };
}

function seedVersion(id: string, mediaKind: "video" | "image", projectId?: string) {
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: "usr_1",
      dataRef: `storage/videos/${id}.mp4`,
      sha256: id,
      byteLength: 10,
      mediaKind,
      mediaType: mediaKind === "video" ? "video/mp4" : "image/png",
      displayName: `${id}.mp4`,
      createdAt: 1,
    })
    .run();
  if (!projectId) return;
  db.insert(mediaAssetMemberships)
    .values({
      id: `mem_${id}`,
      scopeId: `scope_${projectId}`,
      mediaVersionId: id,
      sourceKind: "upload",
      sourceId: id,
      createdAt: 1,
    })
    .run();
}

function seedStoryboard(id: string, order: number, episodeId = "sep_1") {
  db.insert(storyboards)
    .values({
      id,
      projectId: "prj_1",
      scriptEpisodeId: episodeId,
      order,
      durationSec: 3,
      visualPrompt: "原提示词",
      promptStatus: "authored",
      videoDesc: { shotSize: "wide", cameraMovement: "static" },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

async function createViaRoute(body: unknown = { sourceMediaVersionId: "ver_video" }) {
  const response = await POST(post(body), ctx("prj_1"));
  return { response, body: (await response.json()) as Record<string, any> };
}

function addShots(breakdownId: string, taskId: string) {
  const result = materializeBreakdownShots(db, {
    projectId: "prj_1",
    breakdownId,
    expectedTaskId: taskId,
    shots: [
      { startMs: 0, endMs: 2_000, cutScore: null },
      { startMs: 2_000, endMs: 5_500, cutScore: 0.8 },
    ],
  });
  if (!result.ok) throw new Error("materialize failed");
  return db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, breakdownId))
    .orderBy(referenceBreakdownShots.ord)
    .all();
}

const transcriptionProvider = {
  def: {
    id: "generic-transcription",
    models: [{ kind: "transcription", modelName: "asr-1", responseShape: "text" }],
  },
  config: {},
  modelName: "asr-1",
};

beforeEach(() => {
  for (const table of [
    referenceBreakdowns,
    mediaAssetMemberships,
    mediaAssetVersions,
    storyboards,
    tasks,
    creationScopes,
    projects,
    users,
  ]) {
    db.delete(table).run();
  }
  rmSync(join(dataDir, "storage"), { recursive: true, force: true });
  db.insert(users)
    .values([
      { id: "usr_1", name: "U1", passwordHash: "h", createdAt: 1 },
      { id: "usr_2", name: "U2", passwordHash: "h", createdAt: 1 },
    ])
    .run();
  for (const [id, userId] of [
    ["prj_1", "usr_1"],
    ["prj_2", "usr_2"],
  ] as const) {
    db.insert(projects).values({ id, userId, name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(creationScopes)
      .values({
        id: `scope_${id}`,
        ownerUserId: userId,
        projectId: id,
        kind: "project",
        createdAt: 1,
      })
      .run();
  }
  seedVersion("ver_video", "video", "prj_1");
  seedVersion("ver_other", "video", "prj_2");
  seedVersion("ver_img", "image", "prj_1");
  mocks.currentUserId.mockResolvedValue("usr_1");
  mocks.probeDeliveryMedia.mockReset();
  mocks.probeDeliveryMedia.mockResolvedValue(probeOk());
  mocks.resolveProvider.mockReset();
  mocks.resolveProvider.mockImplementation(() => {
    throw new Error("No enabled transcription provider");
  });
});

describe("D-807 项目隔离", () => {
  it("他人项目在每条拉片路由上都是 404", async () => {
    const created = await createViaRoute();
    expect(created.response.status).toBe(201);
    const id = created.body.breakdown.id as string;
    expect((await GET(new Request("http://x"), ctx("prj_2"))).status).toBe(404);
    expect((await POST(post({ sourceMediaVersionId: "ver_other" }), ctx("prj_2"))).status).toBe(
      404,
    );
    expect((await GET_ONE(new Request("http://x"), one("prj_2", id))).status).toBe(404);
    expect((await DELETE(new Request("http://x"), one("prj_2", id))).status).toBe(404);
    expect((await RESUME(post({}), one("prj_2", id))).status).toBe(404);
    expect((await DIALOGUE(post({}), one("prj_2", id))).status).toBe(404);
    expect(
      (await APPLY(post({ scriptEpisodeId: "sep_1", mapping: [], fields: [] }), one("prj_2", id)))
        .status,
    ).toBe(404);
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(1);
  });
});

describe("D-807 创建", () => {
  it("输入校验负例一律 400 invalid_input，且不建行不建任务", async () => {
    for (const body of [
      {},
      { sourceMediaVersionId: "" },
      { sourceMediaVersionId: "ver_video", title: "x".repeat(121) },
      { sourceMediaVersionId: "ver_video", params: { sceneThreshold: 0.99 } },
      { sourceMediaVersionId: "ver_video", params: { extra: 1 } },
      { sourceMediaVersionId: "ver_video", extra: 1 },
    ]) {
      const { response, body: payload } = await createViaRoute(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(payload.error).toBe("invalid_input");
    }
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("版本不在本项目范围（别的项目或不存在）是 404，非视频是 422", async () => {
    for (const sourceMediaVersionId of ["ver_other", "ver_missing"]) {
      const { response, body } = await createViaRoute({ sourceMediaVersionId });
      expect(response.status).toBe(404);
      expect(body.error).toBe("not_found");
    }
    const image = await createViaRoute({ sourceMediaVersionId: "ver_img" });
    expect(image.response.status).toBe(422);
    expect(image.body.error).toBe("breakdown_source_not_video");
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
  });

  it("探测失败映射 422：超长、无视频流、读不了；都不留行也不建任务", async () => {
    mocks.probeDeliveryMedia.mockResolvedValueOnce(probeOk({ durationSec: 31 * 60 }));
    const tooLong = await createViaRoute();
    expect(tooLong.response.status).toBe(422);
    expect(tooLong.body.error).toBe("breakdown_source_too_long");

    mocks.probeDeliveryMedia.mockResolvedValueOnce(probeOk({ video: false }));
    const noVideo = await createViaRoute();
    expect(noVideo.response.status).toBe(422);
    expect(noVideo.body.error).toBe("breakdown_source_no_video");

    mocks.probeDeliveryMedia.mockResolvedValueOnce({
      status: "unknown",
      cached: false,
      error: { code: "probe_failed", classification: "unknown" },
    });
    const unreadable = await createViaRoute();
    expect(unreadable.response.status).toBe(422);
    expect(unreadable.body.error).toBe("breakdown_source_unreadable");

    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("成功返回 201 带任务 id，拉片挂上任务，响应不含宿主路径与 checkpoint", async () => {
    const { response, body } = await createViaRoute({
      sourceMediaVersionId: "ver_video",
      title: "参考片",
      params: { sceneThreshold: 0.4 },
    });
    expect(response.status).toBe(201);
    const taskRow = db.select().from(tasks).get();
    expect(taskRow).toMatchObject({
      id: body.taskId,
      projectId: "prj_1",
      type: "reference_breakdown",
      relatedObject: { kind: "reference_breakdown", id: body.breakdown.id },
    });
    const row = db.select().from(referenceBreakdowns).get();
    expect(row).toMatchObject({ taskId: body.taskId, state: "queued", title: "参考片" });
    expect(row?.params).toMatchObject({ sceneThreshold: 0.4 });
    expect(body.breakdown.sourceUrl).toBe("/api/media-versions/ver_video");
    expect(body.breakdown).not.toHaveProperty("scanCheckpoint");
    expect(JSON.stringify(body)).not.toContain("storage/");
  });
});

describe("D-807 读取与删除", () => {
  it("列表按创建倒序带镜头数，详情带按序镜头与代表帧 URL，未知 id 404", async () => {
    const first = await createViaRoute();
    const second = await createViaRoute();
    const firstId = first.body.breakdown.id as string;
    const shots = addShots(firstId, first.body.taskId);
    db.update(referenceBreakdownShots)
      .set({ keyframeRef: `storage/intermediate/breakdowns/${firstId}/frames/0.jpg` })
      .where(eq(referenceBreakdownShots.id, shots[0]?.id ?? ""))
      .run();

    const list = (await (await GET(new Request("http://x"), ctx("prj_1"))).json()) as {
      breakdowns: Array<{ id: string; shotCount: number; coverKeyframeUrl: string | null }>;
    };
    expect(list.breakdowns.map((item) => item.id)).toEqual([second.body.breakdown.id, firstId]);
    expect(list.breakdowns[1]?.shotCount).toBe(2);
    expect(list.breakdowns[1]?.coverKeyframeUrl).toBe(
      `/api/projects/prj_1/media?path=${encodeURIComponent(`storage/intermediate/breakdowns/${firstId}/frames/0.jpg`)}`,
    );

    const detail = await GET_ONE(new Request("http://x"), one("prj_1", firstId));
    expect(detail.status).toBe(200);
    const payload = (await detail.json()) as {
      shots: Array<{ ord: number; keyframeUrl: string | null }>;
    };
    expect(payload.shots.map((shot) => shot.ord)).toEqual([0, 1]);
    expect(payload.shots[0]?.keyframeUrl).toContain("/api/projects/prj_1/media?path=");
    expect(payload.shots[1]?.keyframeUrl).toBeNull();

    expect((await GET_ONE(new Request("http://x"), one("prj_1", "rbd_missing"))).status).toBe(404);
  });

  it("删除取消活动任务、删行与中间产物目录，之后 404", async () => {
    const { body } = await createViaRoute();
    const id = body.breakdown.id as string;
    const dir = join(dataDir, "storage", "intermediate", "breakdowns", id);
    mkdirSync(dir, { recursive: true });

    const response = await DELETE(new Request("http://x"), one("prj_1", id));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(existsSync(dir)).toBe(false);
    expect(db.select().from(tasks).where(eq(tasks.id, body.taskId)).get()?.state).toBe("cancelled");
    expect((await DELETE(new Request("http://x"), one("prj_1", id))).status).toBe(404);
  });
});

describe("D-807 继续", () => {
  it("queued 与 running 不可继续（409），failed 继续得到新任务，并发的第二次 409", async () => {
    const { body } = await createViaRoute();
    const id = body.breakdown.id as string;
    const queued = await RESUME(post({}), one("prj_1", id));
    expect(queued.status).toBe(409);
    expect((await queued.json()).error).toBe("breakdown_not_resumable");

    db.update(referenceBreakdowns)
      .set({ state: "failed", failureCode: "ffmpeg_not_found" })
      .where(eq(referenceBreakdowns.id, id))
      .run();
    db.update(tasks).set({ state: "failed" }).where(eq(tasks.id, body.taskId)).run();
    const resumed = await RESUME(post({}), one("prj_1", id));
    expect(resumed.status).toBe(202);
    const { taskId } = (await resumed.json()) as { taskId: string };
    expect(taskId).not.toBe(body.taskId);
    const row = db.select().from(referenceBreakdowns).get();
    expect(row).toMatchObject({ taskId, state: "queued", failureCode: null });

    const again = await RESUME(post({}), one("prj_1", id));
    expect(again.status).toBe(409);
  });
});

describe("D-807 台词重试", () => {
  async function seedWithShots() {
    const { body } = await createViaRoute();
    const id = body.breakdown.id as string;
    db.update(referenceBreakdowns)
      .set({ state: "succeeded", sourceFacts: { durationMs: 5_500, hasAudio: true } })
      .where(eq(referenceBreakdowns.id, id))
      .run();
    addShots(id, body.taskId);
    return id;
  }

  it("没有镜头 409 breakdown_shots_not_ready", async () => {
    const { body } = await createViaRoute();
    const response = await DIALOGUE(post({}), one("prj_1", body.breakdown.id));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("breakdown_shots_not_ready");
  });

  it("没有识别模型 409 transcription_provider_missing 且不建任务", async () => {
    const id = await seedWithShots();
    const response = await DIALOGUE(post({}), one("prj_1", id));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("transcription_provider_missing");
    expect(
      db
        .select()
        .from(tasks)
        .all()
        .map((task) => task.type),
    ).toEqual(["reference_breakdown"]);
  });

  it("no_audio / pending / recognized 不可重试（409 breakdown_dialogue_not_retryable）", async () => {
    const id = await seedWithShots();
    mocks.resolveProvider.mockReturnValue(transcriptionProvider);
    const states = [
      { state: "no_audio" },
      { state: "pending", taskId: "tsk_x", chunks: [] },
      { state: "recognized", providerName: "p", modelName: "m", chunks: [] },
    ] as const;
    for (const dialogue of states) {
      db.update(referenceBreakdowns).set({ dialogue }).where(eq(referenceBreakdowns.id, id)).run();
      const response = await DIALOGUE(post({}), one("prj_1", id));
      expect(response.status, dialogue.state).toBe(409);
      expect((await response.json()).error).toBe("breakdown_dialogue_not_retryable");
    }
  });

  it("未识别时重试：建识别任务，台词进入 pending 且规划好全部块，保留已完成的块", async () => {
    const id = await seedWithShots();
    db.update(referenceBreakdowns)
      .set({ sourceFacts: { durationMs: 100_000, hasAudio: true } })
      .where(eq(referenceBreakdowns.id, id))
      .run();
    mocks.resolveProvider.mockReturnValue(transcriptionProvider);
    const kept = { index: 0, startMs: 0, endMs: 2_000, done: true, lines: [] };
    setBreakdownDialogue(db, {
      projectId: "prj_1",
      breakdownId: id,
      dialogue: { state: "failed", code: "transcription_unreachable", chunks: [kept] },
    });

    const response = await DIALOGUE(post({}), one("prj_1", id));
    expect(response.status).toBe(202);
    const { taskId } = (await response.json()) as { taskId: string };
    const created = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    expect(created).toMatchObject({
      type: "speech_transcription",
      model: "generic-transcription::asr-1",
      relatedObject: { kind: "reference_breakdown", id },
    });
    const dialogue = db.select().from(referenceBreakdowns).get()?.dialogue as {
      state: string;
      taskId: string;
      chunks: Array<{ index: number; done: boolean }>;
    };
    expect(dialogue.state).toBe("pending");
    expect(dialogue.taskId).toBe(taskId);
    expect(dialogue.chunks[0]).toMatchObject({ index: 0, done: true });
    expect(dialogue.chunks.length).toBeGreaterThan(0);
    expect(dialogue.chunks.some((chunk) => !chunk.done)).toBe(true);
  });
});

describe("D-807 作为参考（apply）", () => {
  it("无镜头 409 breakdown_not_ready；输入越界 400", async () => {
    const { body } = await createViaRoute();
    const id = body.breakdown.id as string;
    seedStoryboard("sb_1", 0);
    const notReady = await APPLY(
      post({
        scriptEpisodeId: "sep_1",
        mapping: [{ shotId: "rbs_x", storyboardId: "sb_1" }],
        fields: ["durationSec"],
      }),
      one("prj_1", id),
    );
    expect(notReady.status).toBe(409);
    expect((await notReady.json()).error).toBe("breakdown_not_ready");

    for (const payload of [
      { scriptEpisodeId: "sep_1", mapping: [], fields: ["durationSec"] },
      { scriptEpisodeId: "sep_1", mapping: [{ shotId: "a", storyboardId: "b" }], fields: [] },
      { scriptEpisodeId: "sep_1", mapping: [{ shotId: "a", storyboardId: "b" }], fields: ["x"] },
      { mapping: [{ shotId: "a", storyboardId: "b" }], fields: ["durationSec"] },
    ]) {
      const response = await APPLY(post(payload), one("prj_1", id));
      expect(response.status, JSON.stringify(payload)).toBe(400);
    }
  });

  it("创建建议不改分镜；换分集的分镜 409 suggestion_storyboard_mismatch", async () => {
    const { body } = await createViaRoute();
    const id = body.breakdown.id as string;
    const shots = addShots(id, body.taskId);
    seedStoryboard("sb_1", 0);
    seedStoryboard("sb_2", 1, "sep_2");

    const created = await APPLY(
      post({
        scriptEpisodeId: "sep_1",
        mapping: [{ shotId: shots[0]?.id, storyboardId: "sb_1" }],
        fields: ["durationSec"],
      }),
      one("prj_1", id),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ created: 1, superseded: 0, skipped: [] });
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.durationSec).toBe(
      3,
    );

    const mismatch = await APPLY(
      post({
        scriptEpisodeId: "sep_1",
        mapping: [{ shotId: shots[1]?.id, storyboardId: "sb_2" }],
        fields: ["durationSec"],
      }),
      one("prj_1", id),
    );
    expect(mismatch.status).toBe(409);
    expect((await mismatch.json()).error).toBe("suggestion_storyboard_mismatch");
  });
});
