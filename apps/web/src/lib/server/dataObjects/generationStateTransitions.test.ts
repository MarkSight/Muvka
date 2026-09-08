import { join } from "node:path";
import {
  assets,
  createDb,
  eq,
  projects,
  runMigrations,
  users,
  videoTracks,
} from "@markartland/db";
import { computeSnapshotCanonicalHash, type GenerationSnapshot } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  freezeTrackGenerationSnapshot,
  transitionAssetGeneration,
  transitionTrackGeneration,
} from "./generationStateTransitions";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const context = {
  projectId: "prj_1",
  actor: "worker" as const,
  source: "task" as const,
  operationId: "op_state",
};

describe("asset generation transitions", () => {
  it("follows queue, start and success edges", () => {
    const db = fixture();
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue"),
    ).toMatchObject({ ok: true, value: { generationState: "queued" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start"),
    ).toMatchObject({ ok: true, value: { generationState: "generating" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "succeed", {
        generatedImagePath: "local://result.png",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        generationState: "succeeded",
        generatedImagePath: "local://result.png",
        structured: { provenance: "synthesized" },
      },
    });
  });

  it("rejects terminal rollback and late completion after cancellation", () => {
    const db = fixture();
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue");
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start");
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "cancel"),
    ).toMatchObject({ ok: true, value: { generationState: "idle" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "succeed", {
        generatedImagePath: "late.png",
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("supports failure retry without permitting duplicate start", () => {
    const db = fixture();
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue");
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start");
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start"),
    ).toMatchObject({ ok: true, reused: true });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "fail", {
        errorReason: "boom",
      }),
    ).toMatchObject({ ok: true, value: { generationState: "failed", errorReason: "boom" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "retry"),
    ).toMatchObject({ ok: true, value: { generationState: "queued" } });
  });
});

describe("video track generation transitions", () => {
  function trackFixture() {
    const db = fixture();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        order: 0,
        prompt: "hero runs",
        durationSec: 5,
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    return db;
  }

  it("freezes snapshot before submission and stores generationSnapshotRef on start", () => {
    const db = trackFixture();
    const snapshotRef = JSON.stringify({
      snapshotId: "snap_1",
      mode: "generate",
      planRef: { planId: "plan_1", revision: 1 },
      groupId: "grp_1",
      profileRef: { profileId: "prof_v1", profileVersion: 1 },
      adapter: "vendorVideo@1.0.0",
      prompt: { stage: "creative_instruction", final: "hero runs" },
      parameters: {
        targetDurationMs: 5000,
        providerDurationSec: 5,
        resolution: null,
        aspectRatio: null,
        seed: null,
        generateAudio: false,
        frameCount: null,
      },
      references: [],
      canonicalHash: "",
    });
    const parsed = JSON.parse(snapshotRef) as GenerationSnapshot;
    parsed.canonicalHash = computeSnapshotCanonicalHash(parsed);
    const refWithHash = JSON.stringify(parsed);

    const result = transitionTrackGeneration(
      db,
      context,
      "trk_1",
      "start",
      { generationSnapshotRef: refWithHash },
    );
    expect(result.ok).toBe(true);
    const track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    expect(track?.generationSnapshotRef).toBe(refWithHash);
    expect(track?.state).toBe("generating");
  });

  it("saves remoteJobId immediately on submit", () => {
    const db = trackFixture();
    const result = transitionTrackGeneration(
      db,
      context,
      "trk_1",
      "start",
      { remoteJobId: "remote_job_123" },
    );
    expect(result.ok).toBe(true);
    const track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    expect(track?.remoteJobId).toBe("remote_job_123");
    expect(track?.state).toBe("generating");
  });

  it("recovery reads generationSnapshotRef rather than current track params", () => {
    const db = trackFixture();
    // Freeze snapshot with original prompt "hero runs"
    const frozen = freezeTrackGenerationSnapshot({
      snapshotId: "snap_rec_1",
      mode: "reference" as const,
      planId: "plan_1",
      planRevision: 1,
      groupId: "grp_1",
      profileId: "prof_v1",
      profileVersion: 1,
      adapter: "vendorVideo@1.0.0",
      track: {
        prompt: "hero runs",
        durationSec: 5,
        model: null,
        resolution: null,
        aspectRatio: null,
        generateAudio: false,
        references: [],
      },
    });
    transitionTrackGeneration(db, context, "trk_1", "start", {
      generationSnapshotRef: frozen,
    });
    // Track prompt changes after submission (user edited it)
    db.update(videoTracks)
      .set({ prompt: "villain walks slowly" })
      .where(eq(videoTracks.id, "trk_1"))
      .run();
    // Recovery reads the track — the generationSnapshotRef still holds "hero runs"
    const track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    const snapshotFromRef = JSON.parse(track?.generationSnapshotRef ?? "{}") as GenerationSnapshot;
    expect(snapshotFromRef.prompt.final).toBe("hero runs");
    expect(track?.prompt).toBe("villain walks slowly");
  });

  it("cancel does not overwrite selectedCandidateId", () => {
    const db = trackFixture();
    // Transition to succeeded with a selection
    transitionTrackGeneration(db, context, "trk_1", "start");
    transitionTrackGeneration(db, context, "trk_1", "succeed", {
      selectedCandidateId: "cnd_best",
    });
    let track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    expect(track?.state).toBe("succeeded");
    expect(track?.selectedCandidateId).toBe("cnd_best");
    // Queue and cancel a new generation
    transitionTrackGeneration(db, context, "trk_1", "queue");
    transitionTrackGeneration(db, context, "trk_1", "start");
    transitionTrackGeneration(db, context, "trk_1", "cancel");
    track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    // Track goes back to idle (was generating → idle), but selection is preserved
    expect(track?.state).toBe("idle");
    expect(track?.selectedCandidateId).toBe("cnd_best");
  });

  it("cancel with no prior selection still works", () => {
    const db = trackFixture();
    transitionTrackGeneration(db, context, "trk_1", "start");
    const result = transitionTrackGeneration(db, context, "trk_1", "cancel");
    expect(result.ok).toBe(true);
    const track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    expect(track?.state).toBe("idle");
    expect(track?.selectedCandidateId).toBeNull();
  });

  it("block action transitions generating track to blocked state", () => {
    const db = trackFixture();
    transitionTrackGeneration(db, context, "trk_1", "start");
    const result = transitionTrackGeneration(db, context, "trk_1", "block");
    expect(result.ok).toBe(true);
    const track = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.id, "trk_1"))
      .get();
    expect(track?.state).toBe("blocked");
  });

  it("block action rejects non-generating tracks", () => {
    const db = trackFixture();
    const result = transitionTrackGeneration(db, context, "trk_1", "block");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_transition");
    }
  });
});

describe("freezeTrackGenerationSnapshot", () => {
  it("produces a valid GenerationSnapshot JSON string", () => {
    const input: Parameters<typeof freezeTrackGenerationSnapshot>[0] = {
      snapshotId: "snap_unit_1",
      mode: "extend",
      planId: "plan_u1",
      planRevision: 2,
      groupId: "grp_u1",
      profileId: "prof_u1",
      profileVersion: 1,
      adapter: "testAdapter@1.0.0",
      track: {
        prompt: "action scene",
        durationSec: 10,
        model: "default",
        resolution: "1080p",
        aspectRatio: "16:9",
        generateAudio: true,
        references: [
          {
            materialId: "mat_1",
            contentHash: "hash_1",
            semanticRole: "identity",
            providerRole: "reference_image",
            order: 0,
          },
        ],
      },
    };
    const json = freezeTrackGenerationSnapshot(input);
    const parsed = JSON.parse(json) as GenerationSnapshot;
    expect(parsed.snapshotId).toBe("snap_unit_1");
    expect(parsed.mode).toBe("extend");
    expect(parsed.prompt.final).toBe("action scene");
    expect(parsed.parameters.targetDurationMs).toBe(10000);
    expect(parsed.references).toHaveLength(1);
    expect(parsed.references[0]?.materialId).toBe("mat_1");
    // canonicalHash must be computed and stable
    expect(parsed.canonicalHash).toBeTruthy();
    expect(typeof parsed.canonicalHash).toBe("string");
    expect(parsed.canonicalHash.length).toBeGreaterThan(0);
  });

  it("supports mode=reference with empty references", () => {
    const json = freezeTrackGenerationSnapshot({
      snapshotId: "snap_ref_1",
      mode: "reference",
      planId: "plan_r1",
      planRevision: 1,
      groupId: "grp_r1",
      profileId: "prof_r1",
      profileVersion: 1,
      adapter: "test@1",
      track: {
        prompt: "reference shot",
        durationSec: 3,
        model: null,
        resolution: null,
        aspectRatio: null,
        generateAudio: false,
        references: [],
      },
    });
    const parsed = JSON.parse(json) as GenerationSnapshot;
    expect(parsed.mode).toBe("reference");
    expect(parsed.references).toEqual([]);
    expect(parsed.canonicalHash).toBeTruthy();
  });
});