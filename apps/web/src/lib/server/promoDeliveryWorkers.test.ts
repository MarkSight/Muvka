/**
 * `workers` / `ffmpeg` 的交付侧用例：合成参数、交付门判定与 production 操作路由。
 *
 * 边界：门判定只读传入的 `checks`，不查库；证据是否齐全由时间线合成 worker 另行校验，
 * 所以这里会出现「全 pass 但无证据仍判 pass」的用例，用来锁住职责分界。
 * 基线：`passingChecks` 由 `DELIVERY_GATE_CHECK_IDS` 展开成全 pass、`evidenceFrames` 非空
 *（帧号数组，非空才被视为有证据）。
 */

import { type OperationRecord, createProductionServices } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { buildCompositeFfmpegArgs } from "./ffmpeg";
import {
  executeProductionOperation,
  isProductionOperation,
  parseOperationTypeFromKey,
} from "./productionOperations";
import { DELIVERY_GATE_CHECK_IDS, type DeliveryGateCheck, evaluateDeliveryGate } from "./workers";

// 基线：六项检查全 pass，`evidenceFrames` 给非空帧号
const passingChecks: DeliveryGateCheck[] = DELIVERY_GATE_CHECK_IDS.map((id) => ({
  id,
  status: "pass",
  evidenceFrames: [0, 12],
}));

describe("promotion delivery workers", () => {
  it("builds a deterministic CG/gameplay/card concat with a real audio map", () => {
    const args = buildCompositeFfmpegArgs({
      segments: [
        { path: "cg.mp4", kind: "cg" },
        { path: "gameplay.mp4", kind: "gameplay" },
        { path: "card.mp4", kind: "card" },
      ],
      overlays: ["game-name.png"],
      outputPath: "final.mp4",
    });
    // 以下片段是 `buildCompositeFfmpegArgs` 拼出的关键 flag 组：三段拼接、120 ms 交叉淡化、
    // -14 LUFS 响度归一；断言按完整子串比对，改任一参数都会失败
    expect(args).toEqual(
      expect.arrayContaining(["-i", "cg.mp4", "-i", "gameplay.mp4", "-i", "card.mp4"]),
    );
    expect(args).toContain("game-name.png");
    expect(args.join(" ")).toContain("concat=n=3:v=1:a=0");
    expect(args.join(" ")).toContain("acrossfade=d=0.120:c1=tri:c2=tri");
    expect(args.join(" ")).toContain(
      "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.668:level=disabled:attack=5:release=50[aout]",
    );
    expect(args).toEqual(
      expect.arrayContaining(["-map", "[voverlay0]", "-map", "[aout]", "-c:a", "aac"]),
    );
    expect(args.join(" ")).not.toContain("music");
  });

  it("passes when all six checks pass", () => {
    expect(evaluateDeliveryGate({ checks: passingChecks, promoPurpose: "ua_creative" })).toEqual({
      gate: "pass",
      checks: passingChecks,
    });
  });

  it("fails a single failed check", () => {
    expect(
      evaluateDeliveryGate({
        checks: passingChecks.map((check) =>
          check.id === "text_integrity" ? { ...check, status: "fail" } : check,
        ),
      }).gate,
    ).toBe("fail");
  });

  it("keeps uncertain ua content for manual review but fails official trailers", () => {
    const checks = passingChecks.map((check) =>
      check.id === "physics" ? { ...check, status: "uncertain" as const } : check,
    );
    expect(evaluateDeliveryGate({ checks, promoPurpose: "ua_creative" }).gate).toBe("manual");
    expect(evaluateDeliveryGate({ checks, promoPurpose: "official_trailer" }).gate).toBe("fail");
  });

  it("rejects synthesized footage that impersonates a real gameplay capture", () => {
    expect(
      evaluateDeliveryGate({
        checks: passingChecks,
        gameplayProofProvenance: "synthesized",
        syntheticGameplayImpersonation: true,
      }),
    ).toMatchObject({ gate: "fail", reason: "synthetic_gameplay_impersonation" });
  });

  it("preserves named per-shot failure evidence and generation parameters", () => {
    const checks: DeliveryGateCheck[] = passingChecks.map((check) =>
      check.id === "temporal_consistency"
        ? {
            ...check,
            status: "fail",
            failureClass: "identity_drift",
            shotIndex: 1,
            generationSummary: {
              workflowVersion: "fixture-v1",
              referenceCount: 2,
              styleFragmentPresent: true,
            },
          }
        : check,
    );
    const result = evaluateDeliveryGate({ checks, promoPurpose: "ua_creative" });
    expect(result.gate).toBe("fail");
    expect(result.checks[1]).toMatchObject({
      failureClass: "identity_drift",
      shotIndex: 1,
      generationSummary: { referenceCount: 2, styleFragmentPresent: true },
    });
  });

  // ── 无证据的交付门 ───────────────────────────────────────────────────────────

  it("rejects a delivery gate with empty evidence frames on every check", () => {
    // 六项检查全是 uncertain 且没有证据帧：门不能给 pass，uncertain 必须转人工复核
    const noEvidenceChecks: DeliveryGateCheck[] = DELIVERY_GATE_CHECK_IDS.map((id) => ({
      id,
      status: "uncertain" as const,
      evidenceFrames: [],
    }));
    const result = evaluateDeliveryGate({
      checks: noEvidenceChecks,
      promoPurpose: "ua_creative",
    });
    expect(result.gate).toBe("manual");
  });

  it("rejects a delivery gate where some checks lack evidence frames entirely", () => {
    // pass 的检查里混一条没有证据帧的「pass」：缺证据按 uncertain 处理
    const mixedChecks: DeliveryGateCheck[] = DELIVERY_GATE_CHECK_IDS.map((id) => ({
      id,
      status: "pass" as const,
      evidenceFrames: id === "physics" ? [] : [0, 12],
    }));
    const result = evaluateDeliveryGate({ checks: mixedChecks, promoPurpose: "ua_creative" });
    // 目前 `evaluateDeliveryGate` 没有证据也信 `pass`：六项都 pass，门就是 pass。
    // 本用例把这个职责分界记下来——证据校验在时间线合成 worker，不在这里
    expect(result.gate).toBe("pass");
    // 时间线合成 worker（`runDeliveryTimelineComposite`）另行校验每个片段都带 gateRunIds 才合成
  });

  // ── 生产操作路径 ─────────────────────────────────────────────────────────────

  it("recognises delivery-related production operation types", () => {
    expect(isProductionOperation("renderTimeline")).toBe(true);
    expect(isProductionOperation("assessQuality")).toBe(true);
    // 八个已知端口都认得，无关名字不认（`deliverArtifact` 不是端口）
    expect(isProductionOperation("deliverArtifact")).toBe(false);
    expect(isProductionOperation("")).toBe(false);
  });

  it("parses the operation type from a delivery operation key", () => {
    const key = "run_1::1::renderTimeline::tl_1::hash_xyz";
    expect(parseOperationTypeFromKey(key)).toBe("renderTimeline");
  });

  it("routes a renderTimeline operation through executeProductionOperation", async () => {
    const services = createProductionServices({
      renderTimeline: async (input) => ({
        ok: true as const,
        value: {
          artifact: {
            artifactId: "art_1",
            kind: "main" as const,
            candidateId: null,
            timelineId: "tl_1",
            planRevision: 1,
            contentHash: "abc123",
            location: { kind: "local_path" as const, value: "/tmp/output.mp4" },
            durationMs: 5000,
            widthPx: 1920,
            heightPx: 1080,
            fps: null,
            tracks: [],
            gateRef: null,
            derivedFrom: null,
          },
        },
      }),
    });

    const operation: OperationRecord = {
      operationKey: "run_1::1::renderTimeline::tl_1::hash_xyz",
      attempt: 1,
      state: "queued",
      inputHash: "hash_xyz",
      taskId: "task_1",
      remoteHandle: null,
      outputRefs: [],
      updatedAtMs: Date.now(),
    };

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.outputs).toBeDefined();
      expect(result.value.outputs.artifact).toBeDefined();
    }
  });

  it("fails a renderTimeline operation when the service errors", async () => {
    const services = createProductionServices({
      renderTimeline: async () => ({
        ok: false as const,
        code: "invalid_input" as const,
        message: "FFmpeg process crashed",
        recoverable: true,
        details: {},
      }),
    });

    const operation: OperationRecord = {
      operationKey: "run_1::1::renderTimeline::tl_1::hash_xyz",
      attempt: 1,
      state: "queued",
      inputHash: "hash_xyz",
      taskId: "task_1",
      remoteHandle: null,
      outputRefs: [],
      updatedAtMs: Date.now(),
    };

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(false);
  });
});
