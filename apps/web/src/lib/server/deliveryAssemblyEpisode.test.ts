/**
 * 集成片装配 worker 入口的拒绝路径（D-505 / D-506）：载荷非法、入口前已取消、预检阻断、源已变化。
 * 预检读模型用替身（真实读模型有自己的测试），库与迁移是真实的；这些路径都发生在任何 ffmpeg 之前。
 */
import { join } from "node:path";
import { createDb, deliveryTimelines, projects, runMigrations, users } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it, vi } from "vitest";
import { runDeliveryAssembly } from "./deliveryAssembly";

const mocks = vi.hoisted(() => ({
  readiness: null as unknown,
  deriveTrackMaster: vi.fn(),
}));
vi.mock("./deliveryAssemblyReadiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./deliveryAssemblyReadiness")>()),
  deliveryAssemblyReadiness: async () => mocks.readiness,
}));
vi.mock("./deliveryTrackMaster", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./deliveryTrackMaster")>()),
  deriveTrackMaster: (...args: unknown[]) => mocks.deriveTrackMaster(...args),
}));

function readiness(overrides: Record<string, unknown> = {}) {
  return {
    ready: true,
    draftOnly: false,
    episodeBlockers: [],
    sourceHash: "hash_a",
    tracks: [
      { trackId: "t1", order: 1, blockers: [], draftOnly: [] },
      { trackId: "t2", order: 2, blockers: [], draftOnly: [] },
    ],
    ...overrides,
  };
}

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function database() {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "x", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

const task = (payload: unknown) =>
  ({
    id: "task_1",
    projectId: "prj_1",
    type: "delivery_assembly",
    state: "running",
    payload,
    relatedObject: { kind: "project", id: "prj_1" },
  }) as unknown as TaskRow;

const episodePayload = {
  scope: "episode",
  episodeId: "ep_1",
  aspect: "9:16",
  locale: "zh",
  draft: false,
  sourceHash: "hash_a",
};

describe("delivery_assembly episode 入口", () => {
  it("载荷非法 → assembly_payload_invalid", async () => {
    await expect(
      runDeliveryAssembly(database(), task({ scope: "episode" }), new AbortController().signal),
    ).rejects.toMatchObject({ message: "assembly_payload_invalid" });
  });

  it("入口前已取消 → assembly_cancelled，ffmpeg 不跑", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = vi.fn();
    await expect(
      runDeliveryAssembly(database(), task(episodePayload), controller.signal, { runFfmpeg: run }),
    ).rejects.toMatchObject({ message: "assembly_cancelled" });
    expect(run).not.toHaveBeenCalled();
  });

  it("B-506-blocked：预检阻断 → assembly_blocked:原因，不衍生轨成片、不建时间线、不跑 ffmpeg", async () => {
    mocks.deriveTrackMaster.mockReset();
    mocks.readiness = readiness({
      ready: false,
      tracks: [{ trackId: "t1", order: 1, blockers: ["source_stale"], draftOnly: [] }],
    });
    const db = database();
    const run = vi.fn();

    await expect(
      runDeliveryAssembly(db, task(episodePayload), new AbortController().signal, {
        runFfmpeg: run,
      }),
    ).rejects.toMatchObject({ message: "assembly_blocked:source_stale" });

    expect(mocks.deriveTrackMaster).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(db.select().from(deliveryTimelines).all()).toEqual([]);
  });

  it("B-501-source-changed：入队后源指纹变了 → assembly_source_changed，不出成片", async () => {
    mocks.deriveTrackMaster.mockReset();
    mocks.readiness = readiness({ sourceHash: "hash_b" });
    const db = database();
    const run = vi.fn();

    await expect(
      runDeliveryAssembly(db, task(episodePayload), new AbortController().signal, {
        runFfmpeg: run,
      }),
    ).rejects.toMatchObject({ message: "assembly_source_changed" });

    expect(mocks.deriveTrackMaster).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(db.select().from(deliveryTimelines).all()).toEqual([]);
  });

  it("装配期间源候选被取消选中：该轨衍生返回 no_selected_video → 任务失败，已衍生的前一轨保留，不建时间线、不跑 ffmpeg", async () => {
    mocks.deriveTrackMaster.mockReset();
    mocks.readiness = readiness();
    mocks.deriveTrackMaster
      .mockResolvedValueOnce({
        ok: true,
        candidateId: "master_1",
        filePath: "storage/intermediate/master_1.mp4",
        reused: false,
        selected: true,
        gateRunId: "gate_1",
        gateStatus: "pass",
      })
      .mockResolvedValueOnce({ ok: false, code: "no_selected_video" });
    const db = database();
    const run = vi.fn();
    const probe = vi.fn(async () => ({
      status: "available",
      cached: false,
      facts: { durationSec: 3, audio: { present: false } },
    })) as unknown as typeof import("./deliveryMediaProbe").probeDeliveryMedia;

    await expect(
      runDeliveryAssembly(db, task(episodePayload), new AbortController().signal, {
        runFfmpeg: run,
        probe,
      }),
    ).rejects.toMatchObject({ message: "track_master_failed:no_selected_video" });

    // 第一轨的轨成片已衍生（由 deriveTrackMaster 自己落库保留），第二轨失败后不往下走。
    expect(mocks.deriveTrackMaster).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(db.select().from(deliveryTimelines).all()).toEqual([]);
  });
});
