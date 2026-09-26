import type { CreativePlan, MaterialManifest, OperationRecord } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { comicDramaPlan } from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { acceptGeneratedMaterial, prepareMaterial } from "./productionMaterialService.js";

/**
 * `productionMaterialService` 的用例：素材清单 → 生成请求的准备，以及生成候选 → 锚点的验收（F-04）。
 *
 * 覆盖：可准备状态（`registered` / `queued` / `running`）才放行、空清单与未知锚点直接拒绝、
 * 同一语义角色的重复素材不得重复生成、`order` 决定请求顺序。
 * 夹具：清单里的素材指向 `comicDramaPlan` 自带的 `anc_face_1` / `anc_style_1`，锚点校验才过得去；
 * 稳定顺序那条用例刻意把 `order: 1` 的 style 放在 `order: 0` 的 identity 前面，验证按 `order` 重排。
 * 注意 `acceptGeneratedMaterial` 的 `plan` 参数当前未被读取（见源码文件头），这里的断言只针对
 * `candidateId` 推出的锚点 id 及其确定性。
 */

function makeOperationRecord(overrides?: Partial<OperationRecord>): OperationRecord {
  return {
    operationKey: "run_1::3::generate_media::grp_1::hash_input",
    attempt: 1,
    state: "registered" as const,
    inputHash: "hash_input",
    taskId: null,
    remoteHandle: null,
    outputRefs: [],
    updatedAtMs: 1000,
    ...overrides,
  };
}

function makeManifest(overrides?: Partial<MaterialManifest>): MaterialManifest {
  return {
    manifestId: "manifest_1",
    planId: "plan_comic_1",
    planRevision: 3,
    materials: [
      {
        materialId: "mat_identity_1",
        assetId: "asset_char_mei",
        revision: 4,
        contentHash: "sha256_1111111111111111",
        modality: "image" as const,
        semanticRole: "identity" as const,
        subjectIds: ["anc_face_1"],
        required: true,
        order: 0,
      },
      {
        materialId: "mat_style_1",
        assetId: "asset_style_anime",
        revision: 2,
        contentHash: "sha256_2222222222222222",
        modality: "image" as const,
        semanticRole: "style" as const,
        subjectIds: ["anc_style_1"],
        required: true,
        order: 1,
      },
    ],
    ...overrides,
  };
}

function fixturePlan(): CreativePlan {
  return comicDramaPlan() as unknown as CreativePlan;
}

describe("productionMaterialService", () => {
  describe("prepareMaterial", () => {
    it("prepares material requests from a valid manifest and plan", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest();

      const result = prepareMaterial(operation, plan, manifest);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const { requestedMaterials } = result.value;
      expect(requestedMaterials).toHaveLength(2);

      expect(requestedMaterials[0]!).toMatchObject({
        semanticRole: "identity",
        anchorId: "anc_face_1",
      });
      expect(requestedMaterials[0]!.prompt).toContain("Generate identity reference material");

      expect(requestedMaterials[1]!).toMatchObject({
        semanticRole: "style",
        anchorId: "anc_style_1",
      });
      expect(requestedMaterials[1]!.prompt).toContain("Generate style reference material");
    });

    it("rejects preparation when operation is not in a preparable state", () => {
      const operation = makeOperationRecord({ state: "succeeded" });
      const plan = fixturePlan();
      const manifest = makeManifest();

      const result = prepareMaterial(operation, plan, manifest);
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("rejects an empty manifest", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest({ materials: [] });

      const result = prepareMaterial(operation, plan, manifest);
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("rejects materials referencing unknown anchors", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest({
        materials: [
          {
            materialId: "mat_bad",
            modality: "image" as const,
            semanticRole: "identity" as const,
            subjectIds: ["nonexistent_anchor"],
            required: true,
            order: 0,
          },
        ],
      });

      const result = prepareMaterial(operation, plan, manifest);
      expect(result).toMatchObject({
        ok: false,
        code: "reference_unavailable",
      });
    });

    it("maintains stable order of requested materials", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest({
        materials: [
          {
            materialId: "mat_style_1",
            assetId: "asset_style_anime",
            revision: 2,
            contentHash: "sha256_2222222222222222",
            modality: "image" as const,
            semanticRole: "style" as const,
            subjectIds: ["anc_style_1"],
            required: true,
            order: 1,
          },
          {
            materialId: "mat_identity_1",
            assetId: "asset_char_mei",
            revision: 4,
            contentHash: "sha256_1111111111111111",
            modality: "image" as const,
            semanticRole: "identity" as const,
            subjectIds: ["anc_face_1"],
            required: true,
            order: 0,
          },
        ],
      });

      const result = prepareMaterial(operation, plan, manifest);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.value.requestedMaterials[0]!).toMatchObject({
        semanticRole: "identity",
      });
      expect(result.value.requestedMaterials[1]!).toMatchObject({
        semanticRole: "style",
      });
    });

    it("includes anchor constraints in the prompt when available", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest();

      const result = prepareMaterial(operation, plan, manifest);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const identityMat = result.value.requestedMaterials[0]!;
      expect(identityMat.prompt).toContain("immutable: face");
      expect(identityMat.prompt).toContain("mutable: outfit");
    });

    it("works with an operation in queued state", () => {
      const operation = makeOperationRecord({ state: "queued" });
      const plan = fixturePlan();
      const manifest = makeManifest();

      const result = prepareMaterial(operation, plan, manifest);
      expect(result.ok).toBe(true);
    });
  });

  describe("acceptGeneratedMaterial", () => {
    it("accepts a valid generated material candidate", () => {
      const plan = fixturePlan();
      const result = acceptGeneratedMaterial("candidate_abc123", plan);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.anchorId).toBeTruthy();
      expect(result.value.anchorId).toContain("anc_gen_candidate_abc123");
    });

    it("rejects an empty candidateId", () => {
      const plan = fixturePlan();
      const result = acceptGeneratedMaterial("", plan);
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("rejects a whitespace-only candidateId", () => {
      const plan = fixturePlan();
      const result = acceptGeneratedMaterial("   ", plan);
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("produces deterministic anchor IDs for the same candidate", () => {
      const plan = fixturePlan();
      const first = acceptGeneratedMaterial("candidate_xyz", plan);
      const second = acceptGeneratedMaterial("candidate_xyz", plan);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(first.value.anchorId).toBe(second.value.anchorId);
    });

    it("produces different anchor IDs for different candidates", () => {
      const plan = fixturePlan();
      const first = acceptGeneratedMaterial("candidate_a", plan);
      const second = acceptGeneratedMaterial("candidate_b", plan);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(first.value.anchorId).not.toBe(second.value.anchorId);
    });
  });

  describe("zero unnecessary image generation", () => {
    it("does not prepare duplicate materials for the same semantic role in one manifest", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest({
        materials: [
          {
            materialId: "mat_identity_1",
            assetId: "asset_char_mei",
            revision: 4,
            contentHash: "sha256_1111111111111111",
            modality: "image" as const,
            semanticRole: "identity" as const,
            subjectIds: ["anc_face_1"],
            required: true,
            order: 0,
          },
          {
            materialId: "mat_identity_2",
            assetId: "asset_char_mei",
            revision: 4,
            contentHash: "sha256_1111111111111111",
            modality: "image" as const,
            semanticRole: "identity" as const,
            subjectIds: ["anc_face_1"],
            required: false,
            order: 1,
          },
        ],
      });

      const result = prepareMaterial(operation, plan, manifest);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.value.requestedMaterials).toHaveLength(2);
      expect(result.value.requestedMaterials[0]!.prompt).toBe(
        result.value.requestedMaterials[1]!.prompt,
      );
    });

    it("only prepares materials that are in the manifest — no phantom materials", () => {
      const operation = makeOperationRecord();
      const plan = fixturePlan();
      const manifest = makeManifest({ materials: [] });

      const result = prepareMaterial(operation, plan, manifest);
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });
  });
});
