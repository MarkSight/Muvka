import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  comfyApiFiles,
  createDb,
  deliveryGateRuns,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  providerConfigs,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContinuityFrameObservation,
  ContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import { encodeModelRef } from "./llm";

const capture = vi.hoisted(() => ({
  generic: [] as Array<Record<string, unknown>>,
  vendor: [] as Array<Record<string, unknown>>,
  comfy: [] as Array<Record<string, unknown>>,
}));

async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  if (method === "POST" && url.endsWith("/v1/videos/generations")) {
    capture.generic.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ id: `video-job-${capture.generic.length}` });
  }
  if (method === "GET" && url.includes("/tasks/")) {
    return Response.json({ status: "succeeded", url: "https://result.test/video.mp4" });
  }
  return new Response("not found", { status: 404 });
}

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => fakeFetch(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit & { purpose?: string }) =>
    fakeFetch(String(url), init),
}));

vi.mock("@markartland/providers", async () => {
  const actual =
    await vi.importActual<typeof import("@markartland/providers")>("@markartland/providers");
  return {
    ...actual,
    runVendorVideoJob: vi.fn(async (...args: unknown[]) => {
      capture.vendor.push(args[3] as Record<string, unknown>);
      const options = args[4] as { onSubmitted?: (id: string) => void } | undefined;
      options?.onSubmitted?.("vendor-job-1");
      return "https://result.test/vendor.mp4";
    }),
  };
});

vi.mock("./comfyClient", () => ({
  runComfyJob: vi.fn(async (...args: unknown[]) => {
    capture.comfy.push(args[2] as Record<string, unknown>);
    const submitted = args[4] as ((id: string) => void) | undefined;
    submitted?.("comfy-job-1");
    return "https://result.test/comfy.mp4";
  }),
  pollComfyJobResult: vi.fn(),
}));

vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (db: Parameters<typeof actual.storeBytes>[0]) =>
      actual.storeBytes(db, Buffer.from("synthetic video bytes"), "videos", "video/mp4"),
    ),
  };
});

import { runVideoGeneration } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const dataRoot = mkdtempSync(join(tmpdir(), "worker-video-continuity-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;

beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  capture.generic = [];
  capture.vendor = [];
  capture.comfy = [];
});

function makeDb(providerId: string) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Continuity",
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: `pcf_${providerId}`,
      providerId,
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "fixture-key", baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  return db;
}

function addContinuityTrack(
  db: ReturnType<typeof makeDb>,
  input: { model: string; prompt?: string; assetCount?: number },
) {
  const definitions = [
    ["scene", "station"],
    ["character", "hero"],
    ["prop", "key"],
    ["prop", "map"],
    ["prop", "lamp"],
  ] as const;
  const chosen = definitions.slice(0, input.assetCount ?? 3);
  if (chosen.length > 0) {
    db.insert(assets)
      .values(
        chosen.map(([type, id]) => ({
          id,
          projectId: "prj_1",
          type,
          name: id,
          generatedImagePath: `https://assets.test/${id}.png`,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    db.insert(mediaAssetVersions)
      .values(
        chosen.map(([, id]) => ({
          id: `media_${id}`,
          ownerUserId: "usr_1",
          dataRef: `https://assets.test/${id}.png`,
          sha256: `sha256_${id}`,
          byteLength: 100,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })),
      )
      .run();
  }
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: "Hero searches the station",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (chosen.length > 0) {
    db.insert(storyboardAssets)
      .values(
        chosen.map(([, assetId], order) => ({
          id: `join_${assetId}`,
          projectId: "prj_1",
          storyboardId: "shot_1",
          assetId,
          assetKind: "asset",
          order,
        })),
      )
      .run();
  }
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: input.prompt ?? "Hero searches the station for the key",
      durationSec: 6,
      model: input.model,
      resolution:
        input.model.includes("MiniMax-") || input.model.includes("minimax-h3") ? "768P" : "720p",
      aspectRatio: "16:9",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: "membership_1",
      projectId: "prj_1",
      videoTrackId: "track_1",
      storyboardId: "shot_1",
      order: 0,
    })
    .run();
}

function addQualifiedFrame(
  db: ReturnType<typeof makeDb>,
  input: { storyboardId: string; role: "first_frame" | "last_frame"; order: number },
) {
  const path = `https://assets.test/${input.storyboardId}.png`;
  if (input.storyboardId === "shot_1") {
    db.update(storyboards).set({ imagePath: path }).where(eq(storyboards.id, "shot_1")).run();
  } else {
    db.insert(storyboards)
      .values({
        id: input.storyboardId,
        projectId: "prj_1",
        order: input.order,
        imagePath: path,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  db.insert(mediaAssetVersions)
    .values({
      id: `media_${input.storyboardId}`,
      ownerUserId: "usr_1",
      dataRef: path,
      sha256: `sha256_${input.storyboardId}`,
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(videoTrackReferences)
    .values({
      id: `ref_${input.role}`,
      projectId: "prj_1",
      videoTrackId: "track_1",
      sourceKind: "storyboard_image",
      sourceId: input.storyboardId,
      role: input.role,
      order: input.order,
    })
    .run();
  if (input.role === "first_frame") {
    db.insert(mediaCandidates)
      .values({
        id: "media_candidate_first",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: input.storyboardId,
        mediaKind: "image",
        filePath: path,
        state: "succeeded",
        selected: true,
        createdAt: 1,
        selectedAt: 1,
      })
      .run();
    db.insert(deliveryGateRuns)
      .values({
        id: "gate_first",
        projectId: "prj_1",
        candidateKind: "media_candidate",
        candidateId: "media_candidate_first",
        policyVersion: "continuity-v1",
        sourceFingerprint: "frame-body-and-snapshot",
        status: "pass",
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
      })
      .run();
  }
}

function task(model: string): TaskRow {
  return {
    id: "task_video",
    projectId: "prj_1",
    type: "video_generation",
    state: "running",
    payload: {},
    relatedObject: { kind: "video_track", id: "track_1" },
    model,
    description: "video",
    createdAt: 1,
  } as unknown as TaskRow;
}

function materialValues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const body = item as Record<string, unknown>;
    return typeof body.value === "string" ? [body.value] : [];
  });
}

describe("video worker continuity manifest", () => {
  it("freezes and dispatches the same ordered refs without selecting the unassessed result", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, { model });

    await runVideoGeneration(db, task(model));

    expect(capture.generic).toHaveLength(1);
    expect(capture.generic[0]?.images).toEqual([
      "https://assets.test/station.png",
      "https://assets.test/hero.png",
      "https://assets.test/key.png",
    ]);
    const candidate = db.select().from(videoCandidates).get()!;
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()!;
    expect(candidate.generationSnapshotRef).toBe(track.generationSnapshotRef);
    expect(candidate.inputFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(candidate.generationSnapshotRef ?? "{}")).toMatchObject({
      mode: "reference",
      references: [
        { semanticRole: "scene", contentHash: "sha256_station" },
        { semanticRole: "identity", contentHash: "sha256_hero" },
        { semanticRole: "prop", contentHash: "sha256_key" },
      ],
    });
    expect(track.selectedCandidateId).toBeNull();
  });

  it("keeps the full scene/identity/prop closure on every multi-shot request", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, {
      model,
      prompt:
        "PER_SHOT_PROMPT_V1\n[SHOT 1 duration=5]\nfirst\n[/SHOT 1]\n[SHOT 2 duration=5]\nsecond\n[/SHOT 2]",
    });

    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(/ffmpeg|Invalid data/i);

    expect(capture.generic).toHaveLength(2);
    expect(capture.generic.map((body) => body.images)).toEqual([
      [
        "https://assets.test/station.png",
        "https://assets.test/hero.png",
        "https://assets.test/key.png",
      ],
      [
        "https://assets.test/station.png",
        "https://assets.test/hero.png",
        "https://assets.test/key.png",
      ],
    ]);
  });

  it("uses the compiled mapper for vendor and the same selected set for ComfyUI", async () => {
    const vendorModel = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const vendorDb = makeDb("hailuo-minimax");
    addContinuityTrack(vendorDb, { model: vendorModel });
    await runVideoGeneration(vendorDb, task(vendorModel));
    expect(capture.vendor[0]).toMatchObject({
      mode: "reference",
      referenceImages: [
        { url: "https://assets.test/station.png", role: "scene" },
        { url: "https://assets.test/hero.png", role: "identity" },
        { url: "https://assets.test/key.png", role: "prop" },
      ],
    });
    // A reference plan never rides a frame slot — on H3 the two carriers are
    // mutually exclusive (D-009/D-018).
    expect(capture.vendor[0]?.firstFrame).toBeUndefined();
    expect(capture.vendor[0]?.lastFrame).toBeUndefined();

    const comfyModel = encodeModelRef("comfyui", "comfyui-minimax-h3-configa-ref2va:wf_1");
    const comfyDb = makeDb("comfyui");
    comfyDb
      .insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(comfyDb, { model: comfyModel });
    await runVideoGeneration(comfyDb, task(comfyModel));
    expect(materialValues(capture.comfy[0]?.material)).toEqual([
      "https://assets.test/station.png",
      "https://assets.test/hero.png",
      "https://assets.test/key.png",
    ]);
  });

  it("uses only a gate-passed keyframe carrier and preserves an explicit previous last frame", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model, assetCount: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_previous", role: "last_frame", order: 1 });

    await runVideoGeneration(db, task(model));

    expect(capture.vendor[0]).toMatchObject({
      mode: "first_last",
      firstFrame: "https://assets.test/shot_1.png",
      lastFrame: "https://assets.test/shot_previous.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
  });

  it("rejects required capacity before candidate creation, billing or submission", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, { model, assetCount: 5 });

    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
      "reference_capacity_insufficient",
    );

    expect(capture.generic).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
    expect(db.select().from(videoTracks).get()?.state).toBe("idle");
  });
});

/* ── carrier admission on the worker path (D-009) ──────────────────────── */

/**
 * The worker plans carriers against its own capability profile. For MiniMax-H3
 * that profile must declare the production contract
 * (`packages/providers/src/productionProfiles.ts`): FL2VA first/last frames AND
 * Ref2VA references, mutually exclusive. `promptFormat:
 * "minimax_h3_reference"` only names the reference prompt shape — reading it as
 * a reference-only capability made D-009's frame mode unreachable on this path.
 */
describe("video worker carrier admission", () => {
  function frozenSnapshot(db: ReturnType<typeof makeDb>): {
    mode: string;
    references: { semanticRole: string; providerRole: string }[];
  } {
    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate.generationSnapshotRef).toBeTruthy();
    return JSON.parse(candidate.generationSnapshotRef ?? "{}") as {
      mode: string;
      references: { semanticRole: string; providerRole: string }[];
    };
  }

  it("plans a gate-passed keyframe as the H3 first-frame carrier and discharges the closure", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

    await runVideoGeneration(db, task(model));

    // The accepted keyframe covers every required subject, so the scene /
    // identity / prop closure rides the frame slot instead of generic
    // references — the two carriers are never mixed.
    expect(capture.vendor).toHaveLength(1);
    expect(capture.vendor[0]).toMatchObject({
      mode: "first",
      firstFrame: "https://assets.test/shot_1.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(capture.vendor[0]?.lastFrame).toBeUndefined();

    const snapshot = frozenSnapshot(db);
    expect(snapshot.mode).toBe("first");
    expect(snapshot.references.map((reference) => reference.providerRole)).toEqual(["first_frame"]);
  });

  it("plans the H3 keyframe plus an explicit previous last frame as first_last", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model, assetCount: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_previous", role: "last_frame", order: 1 });

    await runVideoGeneration(db, task(model));

    expect(capture.vendor[0]).toMatchObject({
      mode: "first_last",
      firstFrame: "https://assets.test/shot_1.png",
      lastFrame: "https://assets.test/shot_previous.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(frozenSnapshot(db).mode).toBe("first_last");
  });

  it("plans the same qualified keyframe on a frame-only profile", async () => {
    const model = encodeModelRef("vidu", "viduq3-turbo");
    const db = makeDb("vidu");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

    await runVideoGeneration(db, task(model));

    // A profile whose contract declares frames but no reference mode still
    // reaches the frame carrier, and never a fabricated reference slot.
    expect(capture.vendor[0]).toMatchObject({
      mode: "first",
      firstFrame: "https://assets.test/shot_1.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(frozenSnapshot(db).mode).toBe("first");
  });
});

/* ── post-generation visual gate selection (T-E05-F03-030) ─────────────── */

const CHARACTER_VISUAL_SPEC = {
  version: 1,
  kind: "character",
  canonicalName: "Hero",
  aliases: [],
  sourceRefs: [],
  face: "oval face",
  immutableTraits: ["silver ear cuff"],
};

/** Single-shot track whose one subject has a canonical visualSpec to verify. */
function addGatedTrack(db: ReturnType<typeof makeDb>, model: string) {
  db.insert(assets)
    .values({
      id: "hero",
      projectId: "prj_1",
      type: "character",
      name: "hero",
      generatedImagePath: "https://assets.test/hero.png",
      structured: { visualSpec: CHARACTER_VISUAL_SPEC },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(mediaAssetVersions)
    .values({
      id: "media_hero",
      ownerUserId: "usr_1",
      dataRef: "https://assets.test/hero.png",
      sha256: "sha256_hero",
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: "Hero searches the station",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboardAssets)
    .values({
      id: "join_hero",
      projectId: "prj_1",
      storyboardId: "shot_1",
      assetId: "hero",
      assetKind: "asset",
      order: 0,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: "Hero searches the station",
      durationSec: 6,
      model,
      resolution: "720p",
      aspectRatio: "16:9",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: "membership_1",
      projectId: "prj_1",
      videoTrackId: "track_1",
      storyboardId: "shot_1",
      order: 0,
    })
    .run();
}

function analyzerWith(facet: "match" | "mismatch"): ContinuityVisionAnalyzer {
  return async (frame) =>
    frame.subjects.map(
      (subject): ContinuityFrameObservation => ({
        subjectId: subject.subjectId,
        visible: true,
        facets: { immutableTraits: facet, signatureMarks: facet },
        state: {},
        confidence: "high",
      }),
    );
}

function frameExtractor() {
  return async () =>
    [0, 3000, 5950].map((timestampMs, index) => ({
      imagePath: `frame-${index}.png`,
      timestampMs,
    }));
}

describe("video worker visual gate selection", () => {
  it("selects the single-shot result only after the visual gate passes", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addGatedTrack(db, model);

    await runVideoGeneration(db, task(model), undefined, undefined, {
      analyzeFrame: analyzerWith("match"),
      extractVideoFrames: frameExtractor(),
      visionModelId: "continuity-vision-test",
    });

    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate.state).toBe("succeeded");
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()?.selectedCandidateId,
    ).toBe(candidate.id);
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "pass", candidateKind: "video_candidate" });
  });

  it("keeps generation success unselected when the gate fails and leaves the track without a film choice", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addGatedTrack(db, model);

    await runVideoGeneration(db, task(model), undefined, undefined, {
      analyzeFrame: analyzerWith("mismatch"),
      extractVideoFrames: frameExtractor(),
      visionModelId: "continuity-vision-test",
    });

    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate).toMatchObject({ state: "succeeded", inputFingerprint: expect.any(String) });
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()!;
    expect(track.state).toBe("succeeded");
    expect(track.selectedCandidateId).toBeNull();
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "fail" });
  });
});
