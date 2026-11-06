import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/*
 * 视频候选恢复动作路由（D-1116）：只有 interrupted 的候选可以重查 / 放弃；候选必须属于路径里的项目与轨道。
 * 真实 SQLite (:memory:) + 真实命令；只替换会话。
 */

const dataDir = mkdtempSync(join(tmpdir(), "track-candidate-recovery-"));
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, projects, users, videoCandidates, videoTracks } = await import(
  "@muvka/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { subscribeProjectChanges } = await import("@/lib/server/projectChangeEvents");
const { eq } = await import("drizzle-orm");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "mine", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "theirs", createdAt: 1, updatedAt: 1 },
  ])
  .run();
db.insert(videoTracks)
  .values([
    { id: "trk_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 },
    { id: "trk_2", projectId: "prj_1", order: 1, createdAt: 1, updatedAt: 1 },
    { id: "trk_other", projectId: "prj_2", order: 0, createdAt: 1, updatedAt: 1 },
  ])
  .run();

function candidate(id: string, trackId: string, recoveryState: string, projectId = "prj_1") {
  db.insert(videoCandidates)
    .values({
      id,
      projectId,
      trackId,
      state: "remote_pending",
      remoteJobId: "job_1",
      remoteProviderId: "generic-video",
      recoveryState,
      recoveryFailingSince: 5,
      linkRefreshCount: 2,
      errorReason: "remote_recovery_interrupted",
      createdAt: 10,
    })
    .run();
  return id;
}

function post(projectId: string, trackId: string, candidateId: string, body: unknown) {
  return POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, trackId, candidateId }) },
  );
}

const rowOf = (id: string) =>
  db.select().from(videoCandidates).where(eq(videoCandidates.id, id)).get();

describe("POST tracks/:trackId/candidates/:candidateId/recovery", () => {
  it("recheck resets counters, schedules now and publishes a track change", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("cnd_recheck", "trk_1", "interrupted");
    const events: unknown[] = [];
    const unsubscribe = subscribeProjectChanges((event) => events.push(event));
    const response = await post("prj_1", "trk_1", id, { action: "recheck" });
    unsubscribe();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      candidate: { id, recoveryState: "pending", linkRefreshCount: 0, recoveryFailingSince: null },
    });
    expect(rowOf(id)).toMatchObject({ recoveryState: "pending", state: "remote_pending" });
    expect(events).toHaveLength(1);
  });

  it("abandon finalizes the candidate", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("cnd_abandon", "trk_2", "interrupted");
    const response = await post("prj_1", "trk_2", id, { action: "abandon" });
    expect(response.status).toBe(200);
    expect(rowOf(id)).toMatchObject({
      state: "failed",
      recoveryState: "abandoned",
      errorReason: "remote_recovery_abandoned",
    });
  });

  it("rejects non-interrupted candidates with 409 recovery_action_not_allowed", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("cnd_pending", "trk_1", "pending");
    const response = await post("prj_1", "trk_1", id, { action: "abandon" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "recovery_action_not_allowed" });
    expect(rowOf(id)?.recoveryState).toBe("pending");
  });

  it("returns 404 for foreign projects, mismatched tracks and unknown candidates", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("cnd_foreign", "trk_other", "interrupted", "prj_2");
    expect((await post("prj_2", "trk_other", id, { action: "recheck" })).status).toBe(404);
    const mine = candidate("cnd_mine", "trk_1", "interrupted");
    expect((await post("prj_1", "trk_2", mine, { action: "recheck" })).status).toBe(404);
    expect((await post("prj_1", "trk_1", "cnd_missing", { action: "recheck" })).status).toBe(404);
    expect(rowOf(mine)?.recoveryState).toBe("interrupted");
  });

  it("returns 400 for unknown actions", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("cnd_bad", "trk_1", "interrupted");
    const response = await post("prj_1", "trk_1", id, { action: "retry" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
  });
});
