import { describe, expect, it } from "vitest";
import { generateCastingSequence } from "./casting";

const baseInput = {
  count: 50,
  total: 3,
  leadCount: 1,
  supportCount: 2,
  pool: ["hero-a", "hero-b", "hero-c", "hero-d", "hero-e", "hero-f"],
  rotation: "round_robin" as const,
  seed: "casting-red-green-1",
};

describe("generateCastingSequence", () => {
  it("replays 50 lineup snapshots byte-for-byte with the same seed", () => {
    const first = generateCastingSequence(baseInput);
    const second = generateCastingSequence({ ...baseInput });

    expect(first.lineups).toEqual(second.lineups);
    expect(JSON.stringify(first.lineups)).toBe(JSON.stringify(second.lineups));
    expect(first.audit).toEqual(second.audit);
    expect(first.audit.resultDigest).toBe(second.audit.resultDigest);
    expect(first.lineups).toHaveLength(50);
    expect(first.lineups[0]).toMatchObject({
      clipIndex: 0,
      leadId: expect.any(String),
      supportIds: expect.arrayContaining([expect.any(String), expect.any(String)]),
    });
    expect(first.lineups[0]?.characterIds).toHaveLength(3);
  });

  it("keeps every five consecutive lead characters distinct", () => {
    const result = generateCastingSequence({
      ...baseInput,
      count: 25,
      pool: ["hero-a", "hero-b", "hero-c", "hero-d", "hero-e"],
      noRepeatWithinN: 5,
    });
    const leads = result.lineups.map((lineup) => lineup.leadId);

    for (let start = 0; start <= leads.length - 5; start += 1) {
      expect(new Set(leads.slice(start, start + 5)).size).toBe(5);
    }
  });

  it("returns the same deterministic error when the pool cannot fill one lineup", () => {
    const input = { ...baseInput, pool: ["hero-a", "hero-b"] };
    let firstError: unknown;
    let secondError: unknown;

    try {
      generateCastingSequence(input);
    } catch (error) {
      firstError = error;
    }
    try {
      generateCastingSequence(input);
    } catch (error) {
      secondError = error;
    }

    expect(firstError).toMatchObject({
      code: "casting_pool_insufficient",
      available: 2,
      required: 3,
    });
    expect(secondError).toMatchObject({
      code: "casting_pool_insufficient",
      available: 2,
      required: 3,
    });
    expect((firstError as Error).message).toBe((secondError as Error).message);
  });

  it("supports all rotations and records a uniform fallback for unweighted rotation", () => {
    const roundRobin = generateCastingSequence({ ...baseInput, count: 6, rotation: "round_robin" });
    const random = generateCastingSequence({ ...baseInput, count: 6, rotation: "random" });
    const weighted = generateCastingSequence({ ...baseInput, count: 6, rotation: "weighted" });

    expect(roundRobin.audit.rotation).toBe("round_robin");
    expect(random.audit.rotation).toBe("random");
    expect(weighted.audit.rotation).toBe("weighted");
    expect(weighted.audit.weightSource).toBe("uniform_fallback");
    expect(
      new Set(roundRobin.lineups.flatMap((lineup) => lineup.characterIds)).size,
    ).toBeGreaterThan(1);
    expect(random.lineups).toEqual(
      generateCastingSequence({ ...baseInput, count: 6, rotation: "random" }).lineups,
    );
  });

  it("lets the seed select a different deterministic sequence", () => {
    const first = generateCastingSequence({ ...baseInput, rotation: "random", seed: "seed-a" });
    const second = generateCastingSequence({ ...baseInput, rotation: "random", seed: "seed-b" });

    expect(JSON.stringify(first.lineups)).not.toBe(JSON.stringify(second.lineups));
  });

  it("uses supplied weights while keeping one lead and N distinct supports per lineup", () => {
    const result = generateCastingSequence({
      ...baseInput,
      count: 8,
      rotation: "weighted",
      weights: {
        "hero-a": 100,
        "hero-b": 1,
        "hero-c": 1,
        "hero-d": 1,
        "hero-e": 1,
        "hero-f": 1,
      },
    });

    expect(result.audit.weightSource).toBe("result_feedback");
    for (const lineup of result.lineups) {
      expect(lineup.characterIds).toHaveLength(3);
      expect(new Set(lineup.characterIds).size).toBe(3);
      expect(lineup.characterIds[0]).toBe(lineup.leadId);
      expect(lineup.characterIds.slice(1)).toEqual(lineup.supportIds);
    }
  });
});
