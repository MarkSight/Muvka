import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, derivedAssets, mediaAssetVersions, mediaCandidates } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";
import { planAssetGeneration } from "./assetGenerationPolicy";
import { compileContinuityMaterials } from "./continuityMaterialCompiler";

const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
const dataRoot = mkdtempSync(join(tmpdir(), "continuity-compiler-"));

beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

function registerFixtureMedia(db: ReturnType<typeof createVisualContinuityNovelFixture>) {
  db.insert(mediaAssetVersions)
    .values(
      Object.values(VISUAL_CONTINUITY_FIXTURE.images).map((dataRef, index) => ({
        id: `media-${index}`,
        ownerUserId: "usr_visual",
        dataRef,
        sha256: `sha256-${index}`,
        byteLength: 100 + index,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })),
    )
    .run();
}

describe("continuity material compiler", () => {
  it("compiles initial asset visual facts without inventing a file location", () => {
    const db = createVisualContinuityNovelFixture();
    const row = db.select().from(assets).where(eq(assets.id, "char_lin")).get()!;
    const plan = planAssetGeneration({
      asset: { id: row.id, type: "character", structured: row.structured },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = compileContinuityMaterials(db, {
      projectId: row.projectId,
      target: { kind: "asset", id: row.id, generationPlan: plan.value },
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        slice: { anchorIds: ["char_lin"], contextNotes: "generationMode=initial" },
        manifest: { materials: [{ modality: "text", semanticRole: "identity" }] },
        locations: {},
      },
    });
  });

  it("separates a preserved asset location from canonical manifest identity", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.insert(mediaCandidates)
      .values({
        id: "candidate-lin",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        targetKind: "asset",
        targetId: "char_lin",
        mediaKind: "image",
        filePath: VISUAL_CONTINUITY_FIXTURE.images.lin,
        state: "succeeded",
        selected: true,
        createdAt: 1,
      })
      .run();
    const row = db.select().from(assets).where(eq(assets.id, "char_lin")).get()!;
    const plan = planAssetGeneration({
      asset: { id: row.id, type: "character", structured: row.structured },
      canonicalImage: { candidateId: "candidate-lin", contentHash: "sha256-0", revision: 3 },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = compileContinuityMaterials(db, {
      projectId: row.projectId,
      target: { kind: "asset", id: row.id, generationPlan: plan.value },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const material = result.value.manifest.materials[0]!;
    expect(material).toMatchObject({
      assetId: "char_lin",
      candidateId: "candidate-lin",
      revision: 3,
      contentHash: "sha256-0",
    });
    expect(result.value.locations[material.materialId]).toBe(VISUAL_CONTINUITY_FIXTURE.images.lin);
    expect(JSON.stringify(result.value.manifest)).not.toContain("assets.test");
  });

  it("uses the same generation contract for derived assets", () => {
    const db = createVisualContinuityNovelFixture();
    const derived = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.id, "drv_lin_raincoat"))
      .get()!;
    const base = db.select().from(assets).where(eq(assets.id, derived.baseAssetId)).get()!;
    const plan = planAssetGeneration({
      asset: { id: derived.id, type: "character", structured: base.structured },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const result = compileContinuityMaterials(db, {
      projectId: derived.projectId,
      target: { kind: "derived_asset", id: derived.id, generationPlan: plan.value },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        slice: { anchorIds: ["drv_lin_raincoat"] },
        manifest: { materials: [{ assetId: "drv_lin_raincoat", semanticRole: "identity" }] },
      },
    });
  });

  it("compiles storyboard scene, identities and prop with stable material ids", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    const first = compileContinuityMaterials(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      target: { kind: "storyboard", id: "shot_ep1_01" },
    });
    const second = compileContinuityMaterials(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      target: { kind: "storyboard", id: "shot_ep1_01" },
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.manifest).toEqual(second.value.manifest);
    expect(first.value.manifest.materials.map((item) => item.semanticRole)).toEqual([
      "scene",
      "identity",
      "identity",
      "prop",
    ]);
    expect(first.value.slice.shotIds).toEqual(["shot_ep1_01"]);
    // D-313：同框两个角色，必需视觉参考是两张角色板；场景与道具是文字提及。
    expect(Object.keys(first.value.locations)).toHaveLength(2);
    expect(first.value.manifest.materials.map((item) => [item.required, item.modality])).toEqual([
      [false, "text"],
      [true, "image"],
      [true, "image"],
      [false, "text"],
    ]);
    expect(JSON.stringify(first.value.manifest)).not.toContain("https://");
  });

  it("compiles a multi-shot track and keeps its frame material runtime-only", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    const result = compileContinuityMaterials(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      target: { kind: "video_track", id: VISUAL_CONTINUITY_FIXTURE.trackId },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.slice.groupIds).toEqual([VISUAL_CONTINUITY_FIXTURE.trackId]);
    expect(result.value.slice.shotIds.length).toBeGreaterThan(1);
    expect(result.value.manifest.materials.at(-1)?.semanticRole).toBe("first_frame");
    expect(Object.keys(result.value.locations)).toHaveLength(
      result.value.manifest.materials.filter((item) => item.modality !== "text").length,
    );
  });

  it("fails closed when a required immutable hash is absent", () => {
    const result = compileContinuityMaterials(createVisualContinuityNovelFixture(), {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      target: { kind: "storyboard", id: "shot_ep1_01" },
    });
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable" });
  });

  it("rejects a hashed local reference outside Data Root", () => {
    const db = createVisualContinuityNovelFixture();
    const outside = mkdtempSync(join(tmpdir(), "continuity-outside-"));
    const outsideFile = join(outside, "qiao.png");
    writeFileSync(outsideFile, "qiao");
    // 场景已是文字提及不读图；必需参考是两个角色，改用第二个角色验证 Data Root 边界。
    db.update(assets)
      .set({ generatedImagePath: outsideFile })
      .where(eq(assets.id, "char_qiao"))
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "outside-media",
        ownerUserId: "usr_visual",
        dataRef: outsideFile,
        sha256: "sha256-outside",
        byteLength: 5,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })
      .run();
    registerFixtureMedia(db);
    const result = compileContinuityMaterials(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      target: { kind: "storyboard", id: "shot_ep1_01" },
    });
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable" });
    rmSync(outside, { recursive: true, force: true });
  });
});
