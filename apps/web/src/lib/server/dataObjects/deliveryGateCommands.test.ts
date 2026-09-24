import { join } from "node:path";
import {
  createDb,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  runMigrations,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type {
  ContinuityQualityCheck,
  ContinuityQualityEvaluation,
  ContinuityQualityStatus,
} from "../continuityQualityEvaluator";
import {
  continuityGateSourceFingerprint,
  createOrReuseDeliveryGateRun,
  recordContinuityQualityEvaluation,
  recordManualDeliveryGateDecision,
} from "./deliveryGateCommands";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const systemContext = {
  projectId: "project_1",
  actor: "system" as const,
  source: "task" as const,
  operationId: "continuity-evidence",
};

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "user_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project_1", userId: "user_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function addMediaCandidate(db: ReturnType<typeof makeDb>, id: string) {
  db.insert(mediaCandidates)
    .values({
      id,
      projectId: "project_1",
      targetKind: "storyboard",
      targetId: `target_${id}`,
      mediaKind: "image",
      state: "succeeded",
      createdAt: 1,
    })
    .run();
}

function check(
  subjectId: string,
  status: "pass" | "warn" | "fail",
  facet = "immutableTraits",
): ContinuityQualityCheck {
  return {
    checkId: `${subjectId}:${facet}:image`,
    subjectId,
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

function evaluation(
  candidateId: string,
  status: ContinuityQualityStatus,
  checks: ContinuityQualityCheck[] = [],
): ContinuityQualityEvaluation {
  return {
    status,
    candidateId,
    candidateHash: `body-${candidateId}`,
    evidenceVersion: "continuity-quality-v1",
    visionModelId: status === "unavailable" ? null : "vision-model",
    visionPromptVersion: "continuity-vision-v1",
    frameTimestampsMs: [],
    checks,
    calls: { ffmpeg: 0, vision: status === "unavailable" ? 0 : 1 },
    ...(status === "unavailable" ? { reasonCode: "vision_model_unavailable" as const } : {}),
  };
}

function persist(
  db: ReturnType<typeof makeDb>,
  candidateId: string,
  status: ContinuityQualityStatus,
  checks: ContinuityQualityCheck[] = [],
  snapshotCanonicalHash = `snapshot-${candidateId}`,
) {
  const evidence = evaluation(candidateId, status, checks);
  return recordContinuityQualityEvaluation(db, systemContext, {
    candidateKind: "media_candidate",
    candidateBodyHash: evidence.candidateHash,
    snapshotCanonicalHash,
    policyVersion: "continuity-policy-v1",
    evaluation: evidence,
  });
}

describe("continuity delivery gate evidence", () => {
  it.each([
    ["pass", "pass", [check("hero", "pass")]],
    ["warn", "unchecked", [check("hero", "warn")]],
    ["fail", "fail", [check("hero", "fail")]],
    ["unavailable", "unchecked", []],
  ] as const)("maps %s evidence to %s without inventing pass", (status, expected, checks) => {
    const db = makeDb();
    const id = `candidate_${status}`;
    addMediaCandidate(db, id);

    const result = persist(db, id, status, [...checks]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.run.status).toBe(expected);
    expect(result.value.results.length).toBeGreaterThan(0);
    expect(result.value.results.every((row) => row.checkId.startsWith("continuity:"))).toBe(true);
    if (status === "unavailable") {
      expect(result.value.results[0]).toMatchObject({
        checkId: "continuity:availability",
        status: "unchecked",
      });
    }
  });

  it("writes independent namespaced checks for every subject and reuses an identical evaluation", () => {
    const db = makeDb();
    addMediaCandidate(db, "candidate_multi");
    const checks = [check("hero", "pass"), check("partner", "pass", "signatureMarks")];

    const first = persist(db, "candidate_multi", "pass", checks);
    const second = persist(db, "candidate_multi", "pass", checks);

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.run.id).toBe(second.value.run.id);
    expect(second.reused).toBe(true);
    expect(second.value.results.map((row) => row.checkId)).toEqual([
      "continuity:hero:immutableTraits:image",
      "continuity:partner:signatureMarks:image",
    ]);
  });

  it("creates a new run when candidate body, snapshot, or policy fingerprint changes", () => {
    const db = makeDb();
    addMediaCandidate(db, "candidate_stale");
    const first = persist(db, "candidate_stale", "pass", [check("hero", "pass")], "snapshot-a");
    const second = persist(db, "candidate_stale", "pass", [check("hero", "pass")], "snapshot-b");

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.run.id).not.toBe(second.value.run.id);
    expect(first.value.sourceFingerprint).not.toBe(second.value.sourceFingerprint);
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, "candidate_stale"))
        .all(),
    ).toHaveLength(2);
  });

  it("preserves manual provenance instead of replacing it with automatic pass", () => {
    const db = makeDb();
    addMediaCandidate(db, "candidate_manual");
    const evidence = evaluation("candidate_manual", "pass", [check("hero", "pass")]);
    const sourceFingerprint = continuityGateSourceFingerprint({
      candidateBodyHash: evidence.candidateHash,
      snapshotCanonicalHash: "snapshot-manual",
      policyVersion: "continuity-policy-v1",
      evidenceVersion: evidence.evidenceVersion,
    });
    const created = createOrReuseDeliveryGateRun(db, systemContext, {
      candidateKind: "media_candidate",
      candidateId: "candidate_manual",
      policyVersion: "continuity-policy-v1",
      sourceFingerprint,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const manual = recordManualDeliveryGateDecision(
      db,
      { ...systemContext, actor: "user", source: "api", operationId: "manual" },
      created.value.id,
      { decision: "approve", reviewerId: "user_1", reason: "reviewed reference identity" },
    );
    expect(manual.ok).toBe(true);

    const recorded = recordContinuityQualityEvaluation(db, systemContext, {
      candidateKind: "media_candidate",
      candidateBodyHash: evidence.candidateHash,
      snapshotCanonicalHash: "snapshot-manual",
      policyVersion: "continuity-policy-v1",
      evaluation: evidence,
    });
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(recorded.value.run.status).toBe("manual");
    expect(recorded.value.run.manualDecision).toMatchObject({ reviewerId: "user_1" });
  });

  it("supports video candidates and rejects cross-project or hash-mismatched evidence", () => {
    const db = makeDb();
    db.insert(videoTracks)
      .values({ id: "track_1", projectId: "project_1", order: 0, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(videoCandidates)
      .values({
        id: "video_1",
        projectId: "project_1",
        trackId: "track_1",
        state: "succeeded",
        durationSec: 5,
        createdAt: 1,
      })
      .run();
    const videoEvidence = evaluation("video_1", "pass", [check("hero", "pass")]);
    expect(
      recordContinuityQualityEvaluation(db, systemContext, {
        candidateKind: "video_candidate",
        candidateBodyHash: videoEvidence.candidateHash,
        snapshotCanonicalHash: "snapshot-video",
        policyVersion: "continuity-policy-v1",
        evaluation: videoEvidence,
      }).ok,
    ).toBe(true);

    expect(
      recordContinuityQualityEvaluation(
        db,
        { ...systemContext, projectId: "other_project" },
        {
          candidateKind: "video_candidate",
          candidateBodyHash: videoEvidence.candidateHash,
          snapshotCanonicalHash: "snapshot-video",
          policyVersion: "continuity-policy-v1",
          evaluation: videoEvidence,
        },
      ),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(
      recordContinuityQualityEvaluation(db, systemContext, {
        candidateKind: "video_candidate",
        candidateBodyHash: "different-body",
        snapshotCanonicalHash: "snapshot-video",
        policyVersion: "continuity-policy-v1",
        evaluation: videoEvidence,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
  });
});
