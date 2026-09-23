import { storyboards } from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";
import {
  type ShotContinuityValidationInput,
  validateShotContinuitySequence,
} from "./shotContinuityValidator";

function state(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    timeOfDay: "day",
    weather: "rain",
    characters: [
      {
        characterAssetId: "hero",
        costume: { assetId: "coat", description: "navy coat" },
        injury: "",
        heldPropAssetIds: ["key"],
      },
    ],
    predecessorStoryboardId: null,
    allowedChanges: [],
    ...overrides,
  };
}

function blocking(
  overrides: { actorX?: number; actorFacing?: number; cameraFacing?: number } = {},
) {
  return {
    version: 1,
    stage: { widthM: 10, depthM: 8 },
    actors: [
      {
        id: "hero-marker",
        assetId: "hero",
        label: "Hero",
        x: overrides.actorX ?? 3,
        y: 4,
        facingDeg: overrides.actorFacing ?? 90,
      },
    ],
    camera: {
      x: 5,
      y: 0,
      heightM: 1.6,
      facingDeg: overrides.cameraFacing ?? 0,
      shotSize: "medium",
      endPose: null,
    },
  };
}

function shot(
  id: string,
  order: number,
  continuityState: unknown,
  overrides: Partial<ShotContinuityValidationInput> = {},
): ShotContinuityValidationInput {
  return {
    id,
    episode: 1,
    sceneNo: 1,
    order,
    videoDesc: { continuityState },
    blocking: blocking(),
    ...overrides,
  };
}

describe("shot continuity sequence validator", () => {
  it("accepts a first shot and a reasoned costume change", () => {
    const result = validateShotContinuitySequence([
      shot("first", 0, state()),
      shot(
        "second",
        1,
        state({
          predecessorStoryboardId: "first",
          characters: [
            {
              characterAssetId: "hero",
              costume: { assetId: "dry-coat", description: "dry coat" },
              injury: "",
              heldPropAssetIds: ["key"],
            },
          ],
          allowedChanges: [
            { field: "characters.hero.costume", reason: "The hero changes after the rain." },
          ],
        }),
      ),
    ]);
    expect(result).toEqual({ status: "pass", issues: [] });
  });

  it("blocks unreasoned weather jumps, held-prop appearance and spatial teleportation", () => {
    const result = validateShotContinuitySequence([
      shot("first", 0, state()),
      shot(
        "second",
        1,
        state({
          weather: "clear",
          characters: [
            {
              characterAssetId: "hero",
              costume: { assetId: "coat", description: "navy coat" },
              injury: "",
              heldPropAssetIds: ["key", "lantern"],
            },
          ],
        }),
        { blocking: blocking({ actorX: 8 }) },
      ),
    ]);
    expect(result.status).toBe("blocked");
    expect(result.issues.map((entry) => entry.code)).toEqual([
      "weather_jump",
      "held_props_jump",
      "blocking_position_jump",
    ]);
    expect(result.issues.every((entry) => entry.predecessorStoryboardId === "first")).toBe(true);
  });

  it("detects deterministic actor-facing and 180-degree camera-axis conflicts", () => {
    const actor = validateShotContinuitySequence([
      shot("first", 0, state()),
      shot("second", 1, state(), { blocking: blocking({ actorFacing: 270 }) }),
    ]);
    expect(actor.issues).toContainEqual(
      expect.objectContaining({ code: "blocking_facing_conflict", severity: "blocked" }),
    );

    const camera = validateShotContinuitySequence([
      shot("first", 0, state()),
      shot("second", 1, state(), { blocking: blocking({ cameraFacing: 180 }) }),
    ]);
    expect(camera.issues).toContainEqual(
      expect.objectContaining({ code: "camera_axis_cross", field: "blocking.camera.axis" }),
    );
  });

  it("resets continuity at scene boundaries", () => {
    const result = validateShotContinuitySequence([
      shot("day", 0, state()),
      shot("night-new-scene", 0, state({ timeOfDay: "night", weather: "snow" }), {
        sceneNo: 2,
        blocking: blocking({ actorX: 9, cameraFacing: 180 }),
      }),
    ]);
    expect(result).toEqual({ status: "pass", issues: [] });
  });

  it("keeps legacy state unverifiable and reports explicit predecessor mistakes as warnings", () => {
    const legacy = validateShotContinuitySequence([shot("legacy", 0, {})]);
    expect(legacy).toEqual({
      status: "unverifiable",
      issues: [
        expect.objectContaining({
          code: "continuity_state_unverifiable",
          severity: "unverifiable",
          storyboardId: "legacy",
        }),
      ],
    });

    const mismatch = validateShotContinuitySequence([
      shot("first", 0, state()),
      shot("second", 1, state({ predecessorStoryboardId: "some-other-shot" })),
    ]);
    expect(mismatch).toEqual({
      status: "warning",
      issues: [expect.objectContaining({ code: "predecessor_mismatch", severity: "warning" })],
    });
  });

  it("fixture contains one reasoned change and one unreasoned jump without changing counts", () => {
    const db = createVisualContinuityNovelFixture();
    const rows = db.select().from(storyboards).all();
    expect(rows).toHaveLength(6);
    expect(VISUAL_CONTINUITY_FIXTURE.storyboardIds).toHaveLength(6);
    const result = validateShotContinuitySequence(rows);
    expect(result.status).toBe("blocked");
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "weather_jump",
        storyboardId: "shot_ep1_03",
        predecessorStoryboardId: "shot_ep1_02",
      }),
    ]);
    expect(result.issues.some((entry) => entry.code === "costume_jump")).toBe(false);
  });
});
