import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/*
 * 视频候选采用路由（F-106 / D-106）：门通过直接采用；没通过则要求人工确认并把人工决定记进门运行；
 * 候选必须属于路径里的项目与轨道且已成功。真实 SQLite (:memory:) + 真实命令；只替换会话与 Data Root。
 * 另有一条守卫用例：`PATCH tracks/:id` 换选中候选仍是 `invalid_transition`（守卫没有放宽）。
 */

const dataDir = mkdtempSync(join(tmpdir(), "track-candidate-select-"));
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
process.env.MARKARTLAND_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const {
  createDb,
  runMigrations,
  projects,
  users,
  videoCandidates,
  videoTracks,
  deliveryGateRuns,
  resolveDataPath,
} = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { PATCH: patchTrack } = await import("../../../route");
const { recordContinuityQualityEvaluation } = await import(
  "@/lib/server/dataObjects/deliveryGateCommands"
);
const { mediaCandidateBodyHash, readMediaCandidateSnapshotHash } = await import(
  "@/lib/server/mediaCandidates"
);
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

function candidate(
  projectId: string,
  trackId: string,
  name: string,
  options: { state?: string; managed?: boolean } = {},
): string {
  const filePath = `storage/videos/${name}.mp4`;
  const fullPath = resolveDataPath(filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `bytes ${name}`);
  const managed = options.managed ?? true;
  db.insert(videoCandidates)
    .values({
      id: `cnd_${name}`,
      projectId,
      trackId,
      filePath,
      state: options.state ?? "succeeded",
      generationSnapshotRef: managed
        ? JSON.stringify({ snapshotId: name, canonicalHash: `canonical-${name}` })
        : null,
      inputFingerprint: managed ? `fingerprint-${name}` : null,
      createdAt: 10,
    })
    .run();
  return `cnd_${name}`;
}

/** 给候选记一条自动通过的门证据，让门状态为 `pass`。 */
function passGate(id: string) {
  const row = db.select().from(videoCandidates).where(eq(videoCandidates.id, id)).get();
  if (!row) throw new Error("missing candidate");
  const bodyHash = mediaCandidateBodyHash({ filePath: row.filePath }) as string;
  const { snapshotHash } = readMediaCandidateSnapshotHash(row);
  const result = recordContinuityQualityEvaluation(
    db,
    { projectId: row.projectId, actor: "worker", source: "task", operationId: `pass:${id}` },
    {
      candidateKind: "video_candidate",
      candidateBodyHash: bodyHash,
      snapshotCanonicalHash: snapshotHash as string,
      policyVersion: "continuity-policy-v1",
      evaluation: {
        status: "pass",
        candidateId: id,
        candidateHash: bodyHash,
        evidenceVersion: "continuity-quality-v1",
        visionModelId: "vision-model",
        visionPromptVersion: "continuity-vision-v1",
        frameTimestampsMs: [],
        checks: [
          {
            checkId: "hero:immutableTraits:video",
            subjectId: "hero",
            subjectKind: "character",
            facet: "immutableTraits",
            status: "pass",
            frameTimestampMs: null,
            detailCode: "visual_fact_match",
          },
        ],
        calls: { ffmpeg: 0, vision: 1 },
      },
    },
  );
  expect(result.ok).toBe(true);
}

function post(projectId: string, trackId: string, candidateId: string, body: unknown = {}) {
  return POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, trackId, candidateId }) },
  );
}

const selectedOf = (trackId: string) =>
  db.select().from(videoTracks).where(eq(videoTracks.id, trackId)).get()?.selectedCandidateId;

describe("POST tracks/:trackId/candidates/:candidateId/select", () => {
  it("adopts directly when the visual gate already passed", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_1", "pass");
    passGate(id);

    const response = await post("prj_1", "trk_1", id);

    expect(response.status).toBe(200);
    expect(selectedOf("trk_1")).toBe(id);
  });

  it("asks for confirmation (409) when the gate has no evidence, and does not select", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_2", "unchecked");

    const response = await post("prj_1", "trk_2", id);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "visual_gate_confirmation_required" });
    expect(selectedOf("trk_2")).toBeNull();
    // 没确认就不写任何门运行。
    const runs = db.select().from(deliveryGateRuns).all();
    expect(runs.filter((run) => run.candidateId === id)).toEqual([]);
  });

  it("rejects a confirmed flag without a reason", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_2", "no-reason");

    const response = await post("prj_1", "trk_2", id, { confirmed: true });

    expect(response.status).toBe(400);
    expect(selectedOf("trk_2")).toBeNull();
  });

  it("adopts after confirmation and records the manual decision on the gate run", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_2", "confirmed");

    const response = await post("prj_1", "trk_2", id, {
      confirmed: true,
      reason: "watched the clip, character matches",
    });

    expect(response.status).toBe(200);
    expect(selectedOf("trk_2")).toBe(id);
    const run = db
      .select()
      .from(deliveryGateRuns)
      .all()
      .find((row) => row.candidateId === id);
    expect(run?.manualDecision).toMatchObject({
      decision: "approve",
      reviewerId: "usr_1",
      reason: "watched the clip, character matches",
    });
  });

  it("requires confirmation (409) before adopting a legacy candidate without snapshot evidence", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_1", "legacy", { managed: false });
    const before = selectedOf("trk_1");

    const response = await post("prj_1", "trk_1", id);

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("visual_gate_confirmation_required");
    expect(selectedOf("trk_1")).toBe(before);
  });

  it("adopts a confirmed legacy candidate with reviewer and reason as manual basis", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_1", "legacy-confirmed", { managed: false });

    const response = await post("prj_1", "trk_1", id, {
      confirmed: true,
      reason: "legacy clip checked by eye",
    });

    expect(response.status).toBe(200);
    expect(selectedOf("trk_1")).toBe(id);
    expect((await response.json()).basis).toEqual({
      kind: "manual_gate_decision",
      reviewerId: "usr_1",
      reason: "legacy clip checked by eye",
    });
    // 旧候选没有可冻结的指纹，建不出门运行；人工依据只随采用响应返回，不伪造门运行。
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .all()
        .some((row) => row.candidateId === id),
    ).toBe(false);
  });

  it("refuses cross-project, cross-track and non-succeeded candidates", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const foreign = candidate("prj_2", "trk_other", "foreign");
    const failed = candidate("prj_1", "trk_1", "failed", { state: "failed" });
    const wrongTrack = candidate("prj_1", "trk_2", "wrong-track");
    const before = selectedOf("trk_1");

    expect((await post("prj_1", "trk_other", foreign)).status).toBe(404);
    expect((await post("prj_1", "trk_1", foreign)).status).toBe(404);
    const failedResponse = await post("prj_1", "trk_1", failed, { confirmed: true, reason: "x" });
    expect(failedResponse.status).toBe(400);
    const wrongTrackResponse = await post("prj_1", "trk_1", wrongTrack, {
      confirmed: true,
      reason: "x",
    });
    expect(wrongTrackResponse.status).toBe(404);
    expect(selectedOf("trk_1")).toBe(before);
    expect(selectedOf("trk_other")).toBeNull();
  });

  it("does not let another user's session adopt (project is invisible)", async () => {
    mocks.currentUserId.mockResolvedValue("usr_2");
    const id = candidate("prj_1", "trk_1", "intruder");

    expect((await post("prj_1", "trk_1", id)).status).toBe(404);
  });

  it("keeps PATCH tracks/:id selectedCandidateId on invalid_transition (guard not relaxed)", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "trk_1", "patch-only");
    const before = selectedOf("trk_1");

    const response = await patchTrack(
      new Request("http://localhost/api", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ selectedCandidateId: id }),
      }),
      { params: Promise.resolve({ projectId: "prj_1", trackId: "trk_1" }) },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_transition" });
    expect(selectedOf("trk_1")).toBe(before);
  });
});
