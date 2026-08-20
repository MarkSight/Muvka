import { join } from "node:path";
import {
  createDb,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  runMigrations,
  users,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import {
  type DeliveryVisualEvidence,
  evaluateAndRecordDeliveryGate,
} from "./deliveryGateEvaluator";
import { clearDeliveryMediaProbeCache, probeDeliveryMedia } from "./deliveryMediaProbe";
import { clipDeliveryStatus } from "./trackAspect";
import type { DeliveryGateCheck } from "./workers";

const context = {
  projectId: "p",
  actor: "system" as const,
  source: "task" as const,
  operationId: "delivery-test",
};
const profile = {
  id: "delivery",
  version: "v1",
  container: ["mov"],
  video: { required: true, codecs: ["h264"] },
};
const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function dbFixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({ id: "u", name: "U", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "p",
      userId: "u",
      name: "P",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function runner(stdout = probeJson()) {
  return async () => ({ stdout, stderr: "" });
}

function probeJson() {
  return JSON.stringify({
    format: { format_name: "mov", duration: "4", bit_rate: "1000" },
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "h264",
        width: 1280,
        height: 720,
        pix_fmt: "yuv420p",
        avg_frame_rate: "30/1",
      },
    ],
  });
}

function visual(status: "pass" | "fail" | "uncertain" = "pass"): DeliveryVisualEvidence {
  const ids: DeliveryGateCheck["id"][] = [
    "anatomy",
    "temporal_consistency",
    "object_continuity",
    "text_integrity",
    "material_integrity",
    "physics",
  ];
  return {
    availability: "available" as const,
    result: {
      gate: status === "fail" ? ("fail" as const) : ("pass" as const),
      checks: ids.map((id) => ({ id, status, evidenceFrames: [] })),
    },
  };
}

describe("delivery gate integration: D-080 through D-085", () => {
  it("migrates fresh and repeated legacy-shaped startup, then preserves immutable idempotent evidence and stale resolution", () => {
    const db = dbFixture();
    runMigrations(db, migrationFolder);
    const first = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "media_candidate",
      candidateId: "c",
      policyVersion: "v1",
      sourceFingerprint: "a",
    });
    const again = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "media_candidate",
      candidateId: "c",
      policyVersion: "v1",
      sourceFingerprint: "a",
    });
    expect(first.ok && again.ok && first.value.id).toBe(again.ok ? again.value.id : "");
    if (!first.ok) throw new Error(first.message);
    expect(
      recordDeliveryGateResult(db, context, first.value.id, {
        checkSource: "spec",
        checkId: "codec",
        status: "pass",
        ruleSource: "profile",
      }).ok,
    ).toBe(true);
    const conflict = recordDeliveryGateResult(db, context, first.value.id, {
      checkSource: "spec",
      checkId: "codec",
      status: "fail",
      ruleSource: "profile",
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) throw new Error("expected immutable evidence conflict");
    expect(conflict.code).toBe("already_exists");
    expect(setDeliveryGateRunStatus(db, context, first.value.id, "pass").ok).toBe(true);
    const stale = resolveDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "c",
      policyVersion: "v2",
      sourceFingerprint: "b",
    });
    expect(stale.ok && stale.value.applicability).toBe("stale");
    const legacy = resolveDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "old",
      policyVersion: "v1",
      sourceFingerprint: "a",
      legacyErrorReason: '{"gate":"pass"}',
    });
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) throw new Error(legacy.message);
    expect(legacy.value).toMatchObject({ applicability: "legacy_unchecked", status: "unchecked" });
  });

  it("classifies injected media probes without invoking a real binary and does not cache failures", async () => {
    clearDeliveryMediaProbeCache();
    const available = await probeDeliveryMedia({
      mediaPath: "virtual.mov",
      sourceFingerprint: "available",
      runCommand: runner(),
    });
    expect(available).toMatchObject({
      status: "available",
      cached: false,
      facts: { container: ["mov"], video: { codec: "h264" } },
    });
    const cached = await probeDeliveryMedia({
      mediaPath: "virtual.mov",
      sourceFingerprint: "available",
      runCommand: runner(),
    });
    expect(cached).toMatchObject({ status: "available", cached: true });
    const unavailable = await probeDeliveryMedia({
      mediaPath: "missing.mov",
      sourceFingerprint: "missing",
      runCommand: async () => {
        const error = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        throw error;
      },
    });
    expect(unavailable).toMatchObject({
      status: "unavailable",
      error: { classification: "unavailable" },
    });
    const timeout = await probeDeliveryMedia({
      mediaPath: "slow.mov",
      sourceFingerprint: "slow",
      timeoutMs: 1,
      runCommand: async () => new Promise(() => {}),
    });
    expect(timeout).toMatchObject({ status: "unknown", error: { code: "probe_timeout" } });
  });

  it("maps spec failures and every visual availability state to evidence rather than a false pass", async () => {
    const db = dbFixture();
    const pass = await evaluateAndRecordDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "pass",
      sourceFingerprint: "pass",
      mediaPath: "pass.mov",
      profile,
      visualEvidence: visual(),
      probe: { runCommand: runner() },
    });
    expect(pass.ok && pass.value.status).toBe("pass");
    const specFail = await evaluateAndRecordDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "bad",
      sourceFingerprint: "bad",
      mediaPath: "bad.mov",
      profile: { ...profile, video: { required: true, codecs: ["vp9"] } },
      visualEvidence: visual(),
      probe: { runCommand: runner() },
    });
    expect(specFail.ok && specFail.value.status).toBe("fail");
    for (const availability of ["unavailable", "unknown", "not_completed"] as const) {
      const result = await evaluateAndRecordDeliveryGate(db, context, {
        candidateKind: "media_candidate",
        candidateId: availability,
        sourceFingerprint: availability,
        mediaPath: `${availability}.mov`,
        profile,
        visualEvidence: { availability },
        probe: { runCommand: runner() },
      });
      expect(result.ok && result.value.status).toBe("unchecked");
      if (result.ok)
        expect(
          result.value.results.filter(
            (item) => item.checkSource === "visual" && item.status === "unchecked",
          ),
        ).toHaveLength(6);
    }
    const uncertain = await evaluateAndRecordDeliveryGate(db, context, {
      candidateKind: "media_candidate",
      candidateId: "uncertain",
      sourceFingerprint: "uncertain",
      mediaPath: "uncertain.mov",
      profile,
      visualEvidence: visual("uncertain"),
      probe: { runCommand: runner() },
    });
    expect(uncertain.ok && uncertain.value.status).toBe("unchecked");
  });

  it("keeps evaluator writes transactional under repeat calls and requires a selected composite plus a passing gate", async () => {
    const db = dbFixture();
    const input = {
      candidateKind: "media_candidate",
      candidateId: "cmp",
      sourceFingerprint: "same",
      mediaPath: "same.mov",
      profile,
      visualEvidence: visual(),
      probe: { runCommand: runner() },
    };
    const [left, right] = await Promise.all([
      evaluateAndRecordDeliveryGate(db, context, input),
      evaluateAndRecordDeliveryGate(db, context, input),
    ]);
    expect(left.ok && right.ok && left.value.run.id).toBe(right.ok ? right.value.run.id : "");
    expect(
      db.select().from(deliveryGateRuns).where(eq(deliveryGateRuns.candidateId, "cmp")).all(),
    ).toHaveLength(1);
    db.insert(videoTracks)
      .values({
        id: "t",
        projectId: "p",
        scriptEpisodeId: "e",
        order: 0,
        selectedCandidateId: "legacy",
        aspectRatio: "16:9",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      clipDeliveryStatus(db, { projectId: "p", scriptEpisodeId: "e", aspects: ["16:9"] }),
    ).toMatchObject({ complete: false, blockers: { "16:9": "missing_composite" } });
    db.insert(mediaCandidates)
      .values({
        id: "cmp",
        projectId: "p",
        targetKind: "video_track",
        targetId: "t",
        mediaKind: "video_composite",
        selected: true,
        createdAt: 1,
        selectedAt: 1,
      })
      .run();
    expect(
      clipDeliveryStatus(db, { projectId: "p", scriptEpisodeId: "e", aspects: ["16:9"] }),
    ).toEqual({ complete: true, missingAspects: [], blockers: {} });
  });
});
