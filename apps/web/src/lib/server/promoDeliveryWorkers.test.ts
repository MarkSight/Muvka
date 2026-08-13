import { describe, expect, it } from "vitest";
import { buildCompositeFfmpegArgs } from "./ffmpeg";
import { DELIVERY_GATE_CHECK_IDS, type DeliveryGateCheck, evaluateDeliveryGate } from "./workers";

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
    expect(args).toEqual(
      expect.arrayContaining(["-i", "cg.mp4", "-i", "gameplay.mp4", "-i", "card.mp4"]),
    );
    expect(args).toContain("game-name.png");
    expect(args.join(" ")).toContain("concat=n=3:v=1:a=0");
    expect(args.join(" ")).toContain("acrossfade=d=0.120:c1=tri:c2=tri");
    expect(args.join(" ")).toContain("loudnorm=I=-14:TP=-1.5:LRA=11[aout]");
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
});
