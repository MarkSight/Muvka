import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  recordMediaCandidateGateDecision,
  resolveMediaCandidateGateEvidence,
} from "@/lib/server/mediaCandidates";
import {
  type MuvkaDb,
  createDb,
  deliveryGateResults,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  storyboards,
  users,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown as MuvkaDb,
  authorized: true,
  admissionReady: true,
  admittedGateStatuses: [] as string[][],
  created: [] as Record<string, unknown>[],
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: state.db,
    taskCenter: {
      createOrReuseActive: (input: Record<string, unknown>) => {
        state.created.push(input);
        return { task: { id: `task-${state.created.length}` }, reused: false };
      },
    },
  }),
}));
vi.mock("@/lib/server/continuityGenerationConsumers", () => ({
  admitGenerationConsumer: () => {
    state.admittedGateStatuses.push(
      state.db
        .select()
        .from(deliveryGateRuns)
        .all()
        .map((run) => run.status),
    );
    return {
      ok: true,
      value: state.admissionReady
        ? { decision: "ready" }
        : { decision: "blocked", errorCode: "continuity_blocked" },
    };
  },
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async () => (state.authorized ? { id: "project", userId: "user" } : null),
}));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => "p::video-model" }));
vi.mock("@/lib/server/taskCreationPolicy", () => ({
  assertTaskEntrypoint: vi.fn(),
  resolveProjectTaskBinding: () => ({}),
}));
vi.mock("@/lib/server/workers", () => ({
  resolveComfyWorkflow: () => ({ id: "workflow", json: "{}" }),
  resolveJobProvider: () => ({
    def: {
      transport: "generic_async_job",
      models: [{ kind: "video", modelName: "video-model", durations: [5] }],
    },
    modelName: "video-model",
  }),
}));

import { POST } from "./route";

const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "video-click-approval-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function call(trackIds = ["track"], extra: Record<string, unknown> = {}) {
  return POST(
    new Request("http://localhost/api/projects/project/tracks/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trackIds, ...extra }),
    }),
    { params: Promise.resolve({ projectId: "project" }) },
  );
}
function addFrame(id: string, order = 0, projectId = "project") {
  const filePath = `storage/images/${id}.png`;
  const fullPath = resolveDataPath(filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `current image bytes ${id}`);
  state.db
    .insert(storyboards)
    .values({
      id,
      projectId,
      order,
      imagePath: filePath,
      visualPrompt: "prompt",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  state.db
    .insert(mediaCandidates)
    .values({
      id: `candidate-${id}`,
      projectId,
      targetKind: "storyboard",
      targetId: id,
      mediaKind: "image",
      filePath,
      state: "succeeded",
      selected: true,
      generationSnapshotRef: JSON.stringify({
        snapshotId: `snapshot-${id}`,
        canonicalHash: `canonical-${id}`,
      }),
      inputFingerprint: `fingerprint-${id}`,
      createdAt: 1,
      selectedAt: 1,
    })
    .run();
  return filePath;
}
function addTrack(id: string, storyboardId: string, order = 0, projectId = "project") {
  state.db
    .insert(videoTracks)
    .values({
      id,
      projectId,
      storyboardId,
      order,
      prompt: "A steady shot",
      durationSec: 5,
      model: "p::video-model",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}
function evidence(candidateId = "candidate-frame") {
  const candidate = state.db
    .select()
    .from(mediaCandidates)
    .where(eq(mediaCandidates.id, candidateId))
    .get()!;
  return resolveMediaCandidateGateEvidence(state.db, {
    projectId: candidate.projectId,
    candidateKind: "media_candidate",
    candidateId,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
  });
}
function decide(decision: "approve" | "reject") {
  return recordMediaCandidateGateDecision(state.db, {
    projectId: "project",
    candidateId: "candidate-frame",
    decision,
    reviewerId: "user",
    reason: "previous user decision",
  });
}

// 产品决策：点击生成即批准；真实路由、候选owner、字节与SQLite，不运行provider。
describe("点击视频生成自动批准当前关键帧", () => {
  beforeEach(() => {
    state.db = createDb(":memory:");
    runMigrations(
      state.db,
      join(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "packages",
        "db",
        "drizzle",
      ),
    );
    state.authorized = true;
    state.admissionReady = true;
    state.admittedGateStatuses = [];
    state.created = [];
    state.db
      .insert(users)
      .values({ id: "user", name: "User", passwordHash: "hash", createdAt: 1 })
      .run();
    state.db
      .insert(projects)
      .values(
        ["project", "other"].map((id) => ({
          id,
          userId: "user",
          name: id,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    addFrame("frame");
    addTrack("track", "frame");
  });

  it("未批准时点击生成，先持久化会话用户的批准再建任务", async () => {
    expect(evidence().status).toBe("unavailable");
    const body = await (await call(undefined, { reviewerId: "forged" })).json();
    expect(body.failures).toEqual([]);
    expect(evidence()).toMatchObject({
      status: "manual",
      stale: false,
      manual: { decision: "approve", reviewerId: "user" },
    });
    expect(evidence().manual?.reason).toContain("video generation");
    expect(state.created).toHaveLength(1);
    expect(state.admittedGateStatuses).toEqual([["manual"]]);
  });

  it("批量生成批准每条轨实际引用的首尾帧，保留未采用和普通参考图", async () => {
    addFrame("tail", 1);
    addFrame("reference", 2);
    addTrack("second", "tail", 1);
    state.db
      .insert(videoTrackReferences)
      .values([
        {
          id: "first",
          projectId: "project",
          videoTrackId: "track",
          sourceKind: "storyboard_image",
          sourceId: "frame",
          role: "first_frame",
          order: 0,
        },
        {
          id: "last",
          projectId: "project",
          videoTrackId: "track",
          sourceKind: "storyboard_image",
          sourceId: "tail",
          role: "last_frame",
          order: 1,
        },
        {
          id: "ordinary",
          projectId: "project",
          videoTrackId: "track",
          sourceKind: "external_frame",
          sourceId: "reference",
          role: "reference_image",
          order: 2,
        },
      ])
      .run();
    state.db
      .insert(mediaCandidates)
      .values({
        id: "unselected",
        projectId: "project",
        targetKind: "storyboard",
        targetId: "frame",
        mediaKind: "image",
        filePath: "storage/images/frame.png",
        state: "succeeded",
        selected: false,
        generationSnapshotRef: JSON.stringify({ canonicalHash: "unselected" }),
        createdAt: 1,
      })
      .run();
    const body = await (await call(["track", "second"])).json();
    expect(body.failures).toEqual([]);
    expect(evidence().status).toBe("manual");
    expect(evidence("candidate-tail").status).toBe("manual");
    expect(evidence("candidate-reference").status).toBe("unavailable");
    expect(evidence("unselected").status).toBe("unavailable");
    expect(state.created).toHaveLength(2);
  });

  it("已有批准及重复点击保留原决定且不追加审批检查项", async () => {
    expect(decide("approve")).not.toHaveProperty("error");
    const before = state.db.select().from(deliveryGateRuns).all();
    const checks = state.db.select().from(deliveryGateResults).all();
    await call();
    await call();
    expect(state.db.select().from(deliveryGateRuns).all()).toEqual(before);
    expect(state.db.select().from(deliveryGateResults).all()).toEqual(checks);
  });

  it("字节变化时点击生成批准当前字节，后续变化仍使证据失效", async () => {
    decide("approve");
    const old = evidence().runId;
    writeFileSync(resolveDataPath("storage/images/frame.png"), "new image bytes");
    expect(evidence().stale).toBe(true);
    await call();
    expect(evidence()).toMatchObject({ status: "manual", stale: false });
    expect(evidence().runId).not.toBe(old);
    writeFileSync(resolveDataPath("storage/images/frame.png"), "changed after click");
    expect(evidence().stale).toBe(true);
  });

  it("明确驳回时保留原决定且整批不建任务", async () => {
    decide("reject");
    addFrame("tail", 1);
    addTrack("second", "tail", 1);
    const before = state.db.select().from(deliveryGateRuns).all();
    const body = await (await call(["track", "second"])).json();
    expect(body.failures).toContainEqual(
      expect.objectContaining({ trackId: "track", code: "gate_decision_conflict" }),
    );
    expect(evidence().manual?.decision).toBe("reject");
    expect(state.db.select().from(deliveryGateRuns).all()).toEqual(expect.arrayContaining(before));
    expect(state.created).toHaveLength(0);
  });

  it.each(["unreadable", "legacy"])("%s候选不伪造批准，也不排入注定失败的任务", async (kind) => {
    if (kind === "unreadable") rmSync(resolveDataPath("storage/images/frame.png"));
    else
      state.db
        .update(mediaCandidates)
        .set({ generationSnapshotRef: null })
        .where(eq(mediaCandidates.id, "candidate-frame"))
        .run();
    const body = await (await call()).json();
    expect(body.failures).toContainEqual(
      expect.objectContaining({ trackId: "track", code: "candidate_not_decidable" }),
    );
    expect(state.db.select().from(deliveryGateRuns).all()).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("请求其他项目轨道不会批准或生成", async () => {
    addFrame("foreign", 1, "other");
    addTrack("foreign-track", "foreign", 1, "other");
    await call(["foreign-track"]);
    expect(state.db.select().from(deliveryGateRuns).all()).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("批准后仍执行原连续性准入，拒绝时不建任务", async () => {
    state.admissionReady = false;
    const body = await (await call()).json();
    expect(body.failures).toContainEqual(expect.objectContaining({ code: "continuity_blocked" }));
    expect(evidence().status).toBe("manual");
    expect(state.created).toHaveLength(0);
  });

  it("没有当前首尾帧时不批准任何其他候选", async () => {
    state.db
      .update(videoTracks)
      .set({ storyboardId: null })
      .where(eq(videoTracks.id, "track"))
      .run();
    await call();
    expect(state.db.select().from(deliveryGateRuns).all()).toHaveLength(0);
    expect(evidence().status).toBe("unavailable");
  });

  it("未授权与非法输入都在批准前拒绝", async () => {
    state.authorized = false;
    expect((await call()).status).toBe(404);
    state.authorized = true;
    expect((await call([])).status).toBe(400);
    expect(state.db.select().from(deliveryGateRuns).all()).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });
});
