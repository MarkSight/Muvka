import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createDb,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  CONTINUITY_QUALITY_EVIDENCE_VERSION,
  type ContinuityQualityCheck,
  type ContinuityQualityEvaluation,
  type ContinuityQualityStatus,
} from "./continuityQualityEvaluator";
import {
  recordContinuityQualityEvaluation,
  recordManualDeliveryGateDecision,
} from "./dataObjects/deliveryGateCommands";
import {
  CONTINUITY_SELECTION_POLICY_VERSION,
  approveTrackKeyframesForGeneration,
  mediaCandidateBodyHash,
  mediaCandidateEvidenceFingerprint,
  readMediaCandidateSnapshotHash,
  recordMediaCandidate,
  recordMediaCandidateGateDecision,
  resolveMediaCandidateGateEvidence,
  selectMediaCandidate,
  withMediaCandidateGateStatus,
} from "./mediaCandidates";

type Db = ReturnType<typeof makeDb>;

const previousDataDir = process.env.MUVKA_DATA_DIR;
const testDataDir = mkdtempSync(join(tmpdir(), "media-candidates-data-"));
process.env.MUVKA_DATA_DIR = testDataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(testDataDir, { recursive: true, force: true });
});

function writeCandidateBody(filePath: string, body = "candidate fixture bytes") {
  const fullPath = resolveDataPath(filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, body);
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedProject(db: Db) {
  db.insert(users)
    .values({
      id: "usr_1",
      name: "User",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function seedStoryboard(db: Db, id = "sb_1") {
  db.insert(storyboards)
    .values({
      id,
      projectId: "prj_1",
      scriptEpisodeId: null,
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      visualPrompt: "prompt",
      videoDesc: {},
      relatedAssetIds: [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function seedEpisode(db: Db) {
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode 1",
      continuityPolicy: "manual",
      continuityEnforcement: "warn",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

const SNAPSHOT_A = JSON.stringify({ snapshotId: "snap_1", canonicalHash: "snapshot-canonical-a" });

/** 记一个受连续性质量门管理的分镜图片候选（带冻结快照引用）。 */
function managedCandidate(
  db: Db,
  input: { filePath?: string; snapshotRef?: string; inputFingerprint?: string } = {},
) {
  const filePath = input.filePath ?? "storage/images/one.png";
  writeCandidateBody(filePath);
  return recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "image",
    filePath,
    state: "succeeded",
    generationSnapshotRef: input.snapshotRef ?? SNAPSHOT_A,
    inputFingerprint: input.inputFingerprint ?? "snapshot-canonical-a",
    select: false,
    createdAt: 10,
  });
}

function legacyCandidate(db: Db, filePath = "storage/images/legacy.png", select = false) {
  return recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "image",
    filePath,
    state: "succeeded",
    select,
    createdAt: 10,
  });
}

function evaluation(
  candidateId: string,
  candidateHash: string,
  status: ContinuityQualityStatus,
  checks: ContinuityQualityCheck[],
): ContinuityQualityEvaluation {
  return {
    status,
    candidateId,
    candidateHash,
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: status === "unavailable" ? null : "vision-model",
    visionPromptVersion: "continuity-vision-v1",
    frameTimestampsMs: [],
    checks,
    calls: { ffmpeg: 0, vision: status === "unavailable" ? 0 : 1 },
    ...(status === "unavailable" ? { reasonCode: "vision_model_unavailable" as const } : {}),
  };
}

function gateCheck(
  status: "pass" | "warn" | "fail",
  facet = "immutableTraits",
): ContinuityQualityCheck {
  return {
    checkId: `hero:${facet}:image`,
    subjectId: "hero",
    subjectKind: "character",
    facet,
    status,
    frameTimestampMs: null,
    detailCode:
      status === "pass"
        ? "visual_fact_match"
        : status === "fail"
          ? "visual_fact_mismatch"
          : "visual_fact_unavailable",
  };
}

/** 按 worker 的真实做法落一条门禁评估（指纹输入一致）。 */
function persistGate(db: Db, candidateId: string, status: ContinuityQualityStatus) {
  const row = db.select().from(mediaCandidates).where(eq(mediaCandidates.id, candidateId)).get();
  if (!row) throw new Error("candidate missing");
  const bodyHash = mediaCandidateBodyHash({ filePath: row.filePath });
  if (!bodyHash || !row.inputFingerprint) throw new Error("candidate identity missing");
  const snapshotHash = readMediaCandidateSnapshotHash(row).snapshotHash;
  if (!snapshotHash) throw new Error("snapshot identity missing");
  const checks = status === "unavailable" ? [] : [gateCheck(status === "fail" ? "fail" : status)];
  return recordContinuityQualityEvaluation(
    db,
    { projectId: "prj_1", actor: "worker", source: "task", operationId: `op-${candidateId}` },
    {
      candidateKind: "media_candidate",
      candidateBodyHash: bodyHash,
      snapshotCanonicalHash: snapshotHash,
      policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
      evaluation: evaluation(candidateId, bodyHash, status, checks),
    },
  );
}

function gateEvidenceFor(db: Db, candidateId: string) {
  const row = db.select().from(mediaCandidates).where(eq(mediaCandidates.id, candidateId)).get();
  if (!row) throw new Error("candidate missing");
  return resolveMediaCandidateGateEvidence(db, {
    projectId: "prj_1",
    candidateKind: "media_candidate",
    candidateId,
    filePath: row.filePath,
    generationSnapshotRef: row.generationSnapshotRef,
    inputFingerprint: row.inputFingerprint,
    legacyErrorReason: row.errorReason,
  });
}

function selectOk(db: Db, input: Parameters<typeof selectMediaCandidate>[1]) {
  const result = selectMediaCandidate(db, input);
  if ("error" in result) throw new Error(`unexpected selection error: ${result.error}`);
  return result;
}

function selectedIds(db: Db) {
  return db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(eq(mediaCandidates.selected, true))
    .all()
    .map((row) => row.id);
}

function storyboardImagePath(db: Db) {
  return db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.imagePath;
}

describe("media candidate quality gate selection", () => {
  it("requires a strict confirmation for warn and unavailable evidence", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const warned = managedCandidate(db, { filePath: "storage/images/warn.png" });
    const unavailable = managedCandidate(db, { filePath: "storage/images/unavailable.png" });
    expect(persistGate(db, warned.id, "warn").ok).toBe(true);
    expect(persistGate(db, unavailable.id, "unavailable").ok).toBe(true);

    expect(selectMediaCandidate(db, { projectId: "prj_1", candidateId: warned.id })).toMatchObject({
      error: "visual_gate_confirmation_required",
      gate: { status: "warn", stale: false },
    });
    // 字符串形式的 `true` 不算严格布尔确认。
    expect(
      selectMediaCandidate(db, {
        projectId: "prj_1",
        candidateId: warned.id,
        confirmation: { confirmed: "true", actor: "usr_1", reason: "looks fine" },
      }),
    ).toMatchObject({ error: "visual_gate_confirmation_required" });
    // 没有 actor 或 reason 的确认不构成溯源信息。
    expect(
      selectMediaCandidate(db, {
        projectId: "prj_1",
        candidateId: warned.id,
        confirmation: { confirmed: true, actor: "  ", reason: "looks fine" },
      }),
    ).toMatchObject({ error: "visual_gate_confirmation_required" });
    expect(selectedIds(db)).toEqual([]);
    expect(storyboardImagePath(db)).toBeNull();

    const confirmed = selectOk(db, {
      projectId: "prj_1",
      candidateId: warned.id,
      confirmation: { confirmed: true, actor: "usr_1", reason: "reviewed the warning" },
    });
    expect(confirmed.gate.status).toBe("warn");
    expect(confirmed.provenance).toMatchObject({
      kind: "confirmed_override",
      actor: "usr_1",
      reason: "reviewed the warning",
      gateStatus: "warn",
    });
    expect(selectedIds(db)).toEqual([warned.id]);

    const repaired = selectOk(db, {
      projectId: "prj_1",
      candidateId: unavailable.id,
      confirmation: { confirmed: true, actor: "usr_1", reason: "vision model unavailable" },
    });
    expect(repaired.gate.status).toBe("unavailable");
    expect(selectedIds(db)).toEqual([unavailable.id]);
  });

  it("selects a pass and refuses a fail even with a confirmation", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const passing = managedCandidate(db, { filePath: "storage/images/pass.png" });
    expect(persistGate(db, passing.id, "pass").ok).toBe(true);

    const result = selectOk(db, { projectId: "prj_1", candidateId: passing.id });
    expect(result.gate.status).toBe("pass");
    expect(result.gate.stale).toBe(false);
    expect(result.provenance.kind).toBe("gate_pass");
    expect(storyboardImagePath(db)).toBe("storage/images/pass.png");

    const failing = managedCandidate(db, { filePath: "storage/images/fail.png" });
    expect(persistGate(db, failing.id, "fail").ok).toBe(true);
    expect(
      selectMediaCandidate(db, {
        projectId: "prj_1",
        candidateId: failing.id,
        confirmation: { confirmed: true, actor: "usr_1", reason: "override" },
      }),
    ).toMatchObject({ error: "candidate_visual_mismatch", gate: { status: "fail" } });
    expect(selectedIds(db)).toEqual([passing.id]);
    expect(storyboardImagePath(db)).toBe("storage/images/pass.png");
  });

  it("invalidates a persisted pass when bytes change at the same path", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const filePath = "storage/videos/same-path.mp4";
    writeCandidateBody(filePath, "old-video-bytes");
    const candidate = managedCandidate(db, { filePath });
    expect(persistGate(db, candidate.id, "pass").ok).toBe(true);
    expect(gateEvidenceFor(db, candidate.id)).toMatchObject({ status: "pass", stale: false });

    // 同路径、同长度的替换不得沿用旧证据。
    writeCandidateBody(filePath, "new-video-bytes");
    expect(gateEvidenceFor(db, candidate.id)).toMatchObject({ status: "unavailable", stale: true });
    expect(
      selectMediaCandidate(db, { projectId: "prj_1", candidateId: candidate.id }),
    ).toMatchObject({
      error: "visual_gate_confirmation_required",
      gate: { status: "unavailable", stale: true },
    });
    expect(selectedIds(db)).toEqual([]);
  });

  it("fails closed for remote and missing body references", () => {
    expect(
      mediaCandidateBodyHash({ filePath: "https://cdn.example/video.mp4?token=secret" }),
    ).toBeNull();
    expect(mediaCandidateBodyHash({ filePath: "storage/videos/not-present.mp4" })).toBeNull();
  });

  it("keeps manual gate provenance as the authority for selection", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    expect(persistGate(db, candidate.id, "warn").ok).toBe(true);
    const run = db
      .select()
      .from(deliveryGateRuns)
      .where(eq(deliveryGateRuns.candidateId, candidate.id))
      .get();
    if (!run) throw new Error("gate run missing");

    const manual = recordManualDeliveryGateDecision(
      db,
      { projectId: "prj_1", actor: "user", source: "api", operationId: "manual-approve" },
      run.id,
      { decision: "approve", reviewerId: "usr_1", reason: "identity confirmed by eye" },
    );
    expect(manual.ok).toBe(true);
    // 重跑自动评估不得抹掉人工决定。
    expect(persistGate(db, candidate.id, "warn").ok).toBe(true);

    const result = selectOk(db, { projectId: "prj_1", candidateId: candidate.id });
    expect(result.gate.status).toBe("manual");
    expect(result.provenance).toMatchObject({
      kind: "manual_gate_decision",
      reviewerId: "usr_1",
      reason: "identity confirmed by eye",
    });
    expect(selectedIds(db)).toEqual([candidate.id]);
  });

  it("treats a stale fingerprint as unavailable instead of a pass", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    expect(persistGate(db, candidate.id, "pass").ok).toBe(true);
    expect(gateEvidenceFor(db, candidate.id).status).toBe("pass");

    // 冻结快照已经换掉（输入重新冻结）：旧的 pass 过期。
    db.update(mediaCandidates)
      .set({
        generationSnapshotRef: JSON.stringify({
          snapshotId: "snap_2",
          canonicalHash: "snapshot-canonical-b",
        }),
        inputFingerprint: "snapshot-canonical-b",
      })
      .where(eq(mediaCandidates.id, candidate.id))
      .run();

    const evidence = gateEvidenceFor(db, candidate.id);
    expect(evidence.status).toBe("unavailable");
    expect(evidence.stale).toBe(true);
    expect(
      selectMediaCandidate(db, { projectId: "prj_1", candidateId: candidate.id }),
    ).toMatchObject({
      error: "visual_gate_confirmation_required",
      gate: { status: "unavailable", stale: true },
    });
    expect(selectedIds(db)).toEqual([]);

    // 快照引用与 input 指纹互相矛盾的行，绑不到任何证据。
    db.update(mediaCandidates)
      .set({ inputFingerprint: "snapshot-canonical-c" })
      .where(eq(mediaCandidates.id, candidate.id))
      .run();
    const mismatched = gateEvidenceFor(db, candidate.id);
    expect(mismatched.status).toBe("unavailable");
    expect(mismatched.stale).toBe(true);
    expect(
      db.select().from(mediaCandidates).where(eq(mediaCandidates.id, candidate.id)).get()
        ?.generationSnapshotRef,
    ).toBeTruthy();
  });

  it("never inherits evidence from another body and guards the canonical replacement", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    seedEpisode(db);
    const first = managedCandidate(db, { filePath: "storage/images/first.png" });
    expect(persistGate(db, first.id, "pass").ok).toBe(true);
    expect(selectOk(db, { projectId: "prj_1", candidateId: first.id }).candidate.selected).toBe(
      true,
    );

    // 同一目标的第二次生成是另一个实体：不能继承上一次的 pass，正式图保持不变。
    const second = managedCandidate(db, { filePath: "storage/images/second.png" });
    expect(selectMediaCandidate(db, { projectId: "prj_1", candidateId: second.id })).toMatchObject({
      error: "visual_gate_confirmation_required",
    });
    expect(selectedIds(db)).toEqual([first.id]);
    expect(storyboardImagePath(db)).toBe("storage/images/first.png");

    expect(persistGate(db, second.id, "pass").ok).toBe(true);
    // `replace_identity` 的乐观守卫：调用方是照着已过期的选中项做的计划。
    expect(
      selectMediaCandidate(db, {
        projectId: "prj_1",
        candidateId: second.id,
        expectedSelectedCandidateId: "mcd_someone_else",
      }),
    ).toMatchObject({ error: "selected_candidate_conflict", gate: { status: "pass" } });

    const replaced = selectOk(db, {
      projectId: "prj_1",
      candidateId: second.id,
      expectedSelectedCandidateId: first.id,
    });
    expect(replaced.provenance.kind).toBe("gate_pass");
    expect(selectedIds(db)).toEqual([second.id]);
    expect(storyboardImagePath(db)).toBe("storage/images/second.png");
    // 不删任何行：被替换的正式候选保留自己的行与快照。
    const previous = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, first.id))
      .get();
    expect(previous?.selected).toBe(false);
    expect(previous?.filePath).toBe("storage/images/first.png");
    expect(previous?.generationSnapshotRef).toBe(SNAPSHOT_A);
    expect(db.select().from(mediaCandidates).all()).toHaveLength(2);
  });

  it("keeps legacy candidates selectable but reports them as unverifiable, not as a pass", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const legacy = legacyCandidate(db);

    const result = selectOk(db, { projectId: "prj_1", candidateId: legacy.id });
    expect(result.gate.status).toBe("legacy_unverifiable");
    expect(result.gate.runId).toBeNull();
    expect(result.provenance).toEqual({ kind: "legacy_unverifiable" });
    expect(selectedIds(db)).toEqual([legacy.id]);
  });

  it("refuses a caller-requested select for a managed candidate without a passing gate", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    writeCandidateBody("storage/images/managed.png");
    const recorded = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: "storage/images/managed.png",
      state: "succeeded",
      generationSnapshotRef: SNAPSHOT_A,
      inputFingerprint: "snapshot-canonical-a",
      select: true,
      createdAt: 10,
    });

    expect(recorded.selected).toBe(false);
    expect(recorded.selection).toMatchObject({
      requested: true,
      selected: false,
      error: "visual_gate_confirmation_required",
      gate: { status: "unavailable" },
    });
    expect(selectedIds(db)).toEqual([]);

    // 之后为另一个实体发起的请求不能继承别的行的 pass。
    expect(persistGate(db, recorded.id, "pass").ok).toBe(true);
    const second = managedCandidate(db, { filePath: "storage/images/managed-2.png" });
    expect(second.selected).toBe(false);
    expect(selectedIds(db)).toEqual([]);
    expect(storyboardImagePath(db)).toBeNull();

    // pass 的行本身可选；请求时带的 select 会走门禁然后生效。
    expect(selectOk(db, { projectId: "prj_1", candidateId: recorded.id }).gate.status).toBe("pass");
    expect(selectedIds(db)).toEqual([recorded.id]);
  });

  it("does not change audio candidate behavior", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const audio = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: "storage/audio/line.mp3",
      state: "succeeded",
      select: true,
      createdAt: 10,
    });

    expect(audio.selected).toBe(true);
    expect(audio.selection).toMatchObject({ requested: true, selected: true, gate: null });
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.audioPath).toBe(
      "storage/audio/line.mp3",
    );
  });

  it("binds the evidence fingerprint to actual bytes and snapshot", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    const row = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, candidate.id))
      .get()!;
    expect(readMediaCandidateSnapshotHash(row).managed).toBe(true);
    expect(readMediaCandidateSnapshotHash(row).snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(readMediaCandidateSnapshotHash(row)).toEqual(readMediaCandidateSnapshotHash(row));
    expect(
      readMediaCandidateSnapshotHash({
        generationSnapshotRef: row.generationSnapshotRef,
        inputFingerprint: "snapshot-canonical-b",
      }).snapshotHash,
    ).not.toBe(readMediaCandidateSnapshotHash(row).snapshotHash);
    expect(
      readMediaCandidateSnapshotHash(legacyCandidate(db, "storage/images/legacy.png")),
    ).toEqual({
      snapshotHash: null,
      managed: false,
    });
    const bodyHash = mediaCandidateBodyHash({ filePath: row.filePath })!;
    const snapshotHash = readMediaCandidateSnapshotHash(row).snapshotHash!;
    expect(mediaCandidateBodyHash({ filePath: "storage/images/one.png?token=leaked" })).toBeNull();
    expect(
      mediaCandidateBodyHash({ filePath: "https://cdn.example/one.png?token=leaked" }),
    ).toBeNull();
    expect(
      mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash: "snapshot-canonical-b" }),
    ).not.toBe(mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash }));
  });

  it("keeps the existing unconditional behavior for legacy candidates", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const first = legacyCandidate(db, "storage/images/first.png", true);
    const second = legacyCandidate(db, "storage/images/second.png", true);
    expect(first.selected).toBe(true);
    expect(second.selected).toBe(true);

    expect(db.select().from(mediaCandidates).all()).toHaveLength(2);
    expect(storyboardImagePath(db)).toBe("storage/images/second.png");

    selectMediaCandidate(db, { projectId: "prj_1", candidateId: first.id, selectedAt: 30 });
    expect(selectedIds(db)).toEqual([first.id]);
    expect(storyboardImagePath(db)).toBe("storage/images/first.png");
  });

  it("keeps repeated selection of the current candidate idempotent", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = legacyCandidate(db, "storage/images/selected.png");
    const first = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      selectedAt: 20,
    });
    const storyboardAfterFirst = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.id, "sb_1"))
      .get();
    const second = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      selectedAt: 30,
    });
    const storyboardAfterSecond = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.id, "sb_1"))
      .get();

    if ("error" in first || "error" in second) throw new Error("unexpected selection error");
    expect(first.candidate.selectedAt).toBe(20);
    expect(first.candidate).toEqual(second.candidate);
    expect(second.candidate.selectedAt).toBe(20);
    expect(second.provenance.kind).toBe("already_selected");
    expect(storyboardAfterSecond?.updatedAt).toBe(storyboardAfterFirst?.updatedAt);
  });
});

describe("media candidate manual gate decision", () => {
  it("records an approval on an unavailable gate so the candidate counts as manually approved", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    expect(persistGate(db, candidate.id, "unavailable").ok).toBe(true);
    expect(gateEvidenceFor(db, candidate.id).status).toBe("unavailable");

    const result = recordMediaCandidateGateDecision(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      decision: "approve",
      reviewerId: "usr_1",
      reason: "identity checked by eye",
    });

    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.gate).toMatchObject({
      status: "manual",
      stale: false,
      manual: { decision: "approve", reviewerId: "usr_1" },
    });
    expect(gateEvidenceFor(db, candidate.id).status).toBe("manual");
  });

  it("creates a current gate run when the candidate was never evaluated", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);

    const result = recordMediaCandidateGateDecision(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      decision: "approve",
      reviewerId: "usr_1",
      reason: "no vision model configured",
    });

    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.gate.status).toBe("manual");
  });

  it("keeps a rejection unqualified", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    expect(persistGate(db, candidate.id, "unavailable").ok).toBe(true);

    const result = recordMediaCandidateGateDecision(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      decision: "reject",
      reviewerId: "usr_1",
      reason: "wrong face",
    });

    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.gate.status).not.toBe("manual");
    expect(result.gate.status).not.toBe("pass");
  });

  it("decides on a fresh run bound to the current bytes when the old evidence is stale", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db, { filePath: "storage/images/stale.png" });
    expect(persistGate(db, candidate.id, "unavailable").ok).toBe(true);
    // 候选字节在评估后被换掉：旧运行的指纹不再匹配，批准不能沿用旧运行。
    writeCandidateBody("storage/images/stale.png", "different bytes");
    expect(gateEvidenceFor(db, candidate.id).stale).toBe(true);

    const result = recordMediaCandidateGateDecision(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      decision: "approve",
      reviewerId: "usr_1",
      reason: "reviewed the replaced image",
    });

    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.gate).toMatchObject({ status: "manual", stale: false });
    expect(db.select().from(deliveryGateRuns).all()).toHaveLength(2);
  });

  it("does not see candidates of another project", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);

    const result = recordMediaCandidateGateDecision(db, {
      projectId: "prj_other",
      candidateId: candidate.id,
      decision: "approve",
      reviewerId: "usr_1",
      reason: "cross project",
    });

    expect(result).toMatchObject({ error: "candidate_not_found" });
    expect(db.select().from(deliveryGateRuns).all()).toHaveLength(0);
  });
});

describe("media candidate list gateStatus", () => {
  it("attaches the same gate status as the selection path, including manual approval", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const passed = managedCandidate(db, { filePath: "storage/images/pass.png" });
    const unchecked = managedCandidate(db, {
      filePath: "storage/images/unchecked.png",
      snapshotRef: JSON.stringify({ snapshotId: "snap_2", canonicalHash: "snapshot-canonical-b" }),
      inputFingerprint: "snapshot-canonical-b",
    });
    const approved = managedCandidate(db, {
      filePath: "storage/images/approved.png",
      snapshotRef: JSON.stringify({ snapshotId: "snap_3", canonicalHash: "snapshot-canonical-c" }),
      inputFingerprint: "snapshot-canonical-c",
    });
    const legacy = legacyCandidate(db, "storage/images/legacy-list.png");
    expect(persistGate(db, passed.id, "pass").ok).toBe(true);
    const approval = recordMediaCandidateGateDecision(db, {
      projectId: "prj_1",
      candidateId: approved.id,
      decision: "approve",
      reviewerId: "usr_1",
      reason: "checked by eye",
    });
    expect("error" in approval).toBe(false);

    const rows = db.select().from(mediaCandidates).all();
    const listed = withMediaCandidateGateStatus(db, "prj_1", rows);
    const statusOf = (id: string) => listed.find((row) => row.id === id)?.gateStatus;

    expect(listed).toHaveLength(rows.length);
    expect(statusOf(passed.id)).toBe("pass");
    expect(statusOf(approved.id)).toBe("manual");
    expect(statusOf(unchecked.id)).toBe("unavailable");
    expect(statusOf(legacy.id)).toBe("legacy_unverifiable");
    // 与选择路径同一口径：逐个候选取到的证据状态必须一致。
    for (const row of rows) {
      expect(statusOf(row.id)).toBe(gateEvidenceFor(db, row.id).status);
    }
  });

  it("leaves non-succeeded candidates without a gateStatus", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const failed = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: null,
      state: "failed",
      select: false,
      createdAt: 10,
    });
    const listed = withMediaCandidateGateStatus(db, "prj_1", [failed]);
    expect(listed[0]?.gateStatus).toBeUndefined();
  });
});

describe("生成动作批准关键帧", () => {
  it("自动评估pass的已采用首帧也记录用户批准，原自动证据保留", () => {
    const db = makeDb();
    seedProject(db);
    seedStoryboard(db);
    const candidate = managedCandidate(db);
    expect(persistGate(db, candidate.id, "pass").ok).toBe(true);
    selectOk(db, { projectId: "prj_1", candidateId: candidate.id });
    db.insert(videoTracks)
      .values({
        id: "track",
        projectId: "prj_1",
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "frame-ref",
        projectId: "prj_1",
        videoTrackId: "track",
        sourceKind: "storyboard_image",
        sourceId: "sb_1",
        role: "first_frame",
        order: 0,
      })
      .run();
    const before = gateEvidenceFor(db, candidate.id);
    expect(before.status).toBe("pass");
    const result = approveTrackKeyframesForGeneration(db, {
      projectId: "prj_1",
      trackId: "track",
      reviewerId: "usr_1",
    });
    expect(result).toEqual({ ok: true });
    expect(gateEvidenceFor(db, candidate.id)).toMatchObject({
      status: "manual",
      runId: before.runId,
      stale: false,
      manual: { decision: "approve", reviewerId: "usr_1" },
    });
    expect(selectedIds(db)).toEqual([candidate.id]);
  });
});
