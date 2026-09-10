import {
  type OperationRecord,
  type ProductionServices,
  createProductionServices,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  executeProductionOperation,
  isProductionOperation,
  parseOperationTypeFromKey,
} from "./productionOperations";
import {
  PER_SHOT_PROMPT_VERSION,
  decodePerShotPromptDocument,
  encodePerShotPromptDocument,
  pendingPromoShots,
} from "./promoShotGeneration";

describe("per-shot promo prompt documents", () => {
  it("preserves the legacy single-shot prompt", () => {
    const text = encodePerShotPromptDocument({ shots: [{ durationSec: 4, prompt: "One shot" }] });
    expect(text).toBe("One shot");
    expect(decodePerShotPromptDocument(text, 4)).toEqual([
      { index: 0, durationSec: 4, prompt: "One shot" },
    ]);
  });

  it("round-trips an ordered multi-shot plan without merging prompts", () => {
    const text = encodePerShotPromptDocument({
      narrative: "A coherent arc",
      shots: [
        { durationSec: 2.5, prompt: "First motion" },
        { durationSec: 3, prompt: "Second motion" },
      ],
    });
    expect(text.startsWith(PER_SHOT_PROMPT_VERSION)).toBe(true);
    expect(decodePerShotPromptDocument(text, 5.5)).toEqual([
      { index: 0, durationSec: 2.5, prompt: "First motion" },
      { index: 1, durationSec: 3, prompt: "Second motion" },
    ]);
  });

  it("resumes after successful shot checkpoints", () => {
    const shots = decodePerShotPromptDocument(
      encodePerShotPromptDocument({
        shots: [
          { durationSec: 2, prompt: "one" },
          { durationSec: 2, prompt: "two" },
          { durationSec: 2, prompt: "three" },
        ],
      }),
      6,
    );
    expect(pendingPromoShots(shots, 2).map((shot) => shot.prompt)).toEqual(["three"]);
  });

  it("rejects malformed versioned documents", () => {
    expect(() =>
      decodePerShotPromptDocument(
        `${PER_SHOT_PROMPT_VERSION}\n[SHOT 2 duration=2]\nx\n[/SHOT 2]`,
        2,
      ),
    ).toThrow("promo_shot_prompt_invalid");
  });

  // --- Operation routing integration ---

  it("recognises shot-generation operation types for routing", () => {
    expect(isProductionOperation("submitGeneration")).toBe(true);
    expect(isProductionOperation("compileRequest")).toBe(true);
    expect(isProductionOperation("assessQuality")).toBe(true);
  });

  it("parses a submitGeneration operation key correctly", () => {
    const opType = parseOperationTypeFromKey("run_1::2::submitGeneration::shot_1::hash_prompt");
    expect(opType).toBe("submitGeneration");
  });

  it("routes a shot-generation operation through executeProductionOperation", async () => {
    const services = createProductionServices({
      submitGeneration: (async (input: unknown) => ({
        ok: true as const,
        value: {
          outcome: {
            state: "succeeded" as const,
            media: {
              location: { kind: "local_path" as const, value: "/tmp/shot.mp4" },
              candidateId: "cand_1",
              contentHash: "abc123",
              durationMs: 4000,
              widthPx: 1920,
              heightPx: 1080,
              hasAudio: false,
            },
          },
        },
      })) as unknown as ProductionServices["submitGeneration"],
    });

    const operation: OperationRecord = {
      operationKey: "run_1::1::submitGeneration::group_1::hash_prompt",
      attempt: 1,
      state: "queued",
      inputHash: "hash_prompt",
      taskId: null,
      remoteHandle: null,
      outputRefs: [],
      updatedAtMs: Date.now(),
    };

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const outcome = (result.value.outputs as Record<string, unknown>).outcome as
        | Record<string, unknown>
        | undefined;
      expect(outcome).toBeDefined();
      expect((outcome as { state?: string })?.state).toBe("succeeded");
    }
  });

  it("routes a compileRequest operation as precursor to submitGeneration", async () => {
    const services = createProductionServices({
      compileRequest: (async (input: unknown) => ({
        ok: true as const,
        value: {
          snapshot: {
            mode: "text" as const,
            prompt: {
              stage: "creative_instruction" as const,
              final: "Compiled prompt for shot generation",
            },
            groupId: "group_1",
            profileRef: null,
            adapter: "default",
            materialOrder: [],
            references: [],
            spec: null,
          },
        },
      })) as unknown as ProductionServices["compileRequest"],
    });

    const operation: OperationRecord = {
      operationKey: "run_1::1::compileRequest::group_1::hash_compile",
      attempt: 1,
      state: "queued",
      inputHash: "hash_compile",
      taskId: null,
      remoteHandle: null,
      outputRefs: [],
      updatedAtMs: Date.now(),
    };

    const result = await executeProductionOperation(operation, services);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.outputs).toBeDefined();
      // compileRequest suggests generate_media as the canonical next operation type
      expect(result.value.nextOperations).toContain("generate_media");
    }
  });
});
