import { describe, expect, it } from "vitest";
import { normalizeStoryboardInput } from "../storyboardInput.js";
import {
  StoryboardRowInputSchema,
  projectStoryboardRowAssociatedAssetIds,
  storyboardRowInputToWriteRow,
} from "../storyboardRowInput.js";

describe("StoryboardRowInputSchema", () => {
  it("rejects a row with no shot content", () => {
    const result = StoryboardRowInputSchema.safeParse({
      sceneNo: 1,
      order: 0,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toContain("Storyboard row must include shot content");
    }
  });

  it("parses a full structured row and applies defaults", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      order: 0,
      visualPrompt: "苏晚卿冷笑",
      shotSize: "medium_close",
      cameraMovement: "push_in",
    });
    expect(row.durationSec).toBe(3);
    expect(row.trackId).toBeNull();
    expect(row.subtitle).toBe("");
    expect(row.soundEffects).toEqual([]);
    expect(row.associatedAssetsIds).toEqual([]);
  });

  it("rejects a non-enum shotSize so the model gets a recoverable error", () => {
    const result = StoryboardRowInputSchema.safeParse({
      sceneNo: 1,
      order: 0,
      visualPrompt: "x",
      shotSize: "近景",
    });
    expect(result.success).toBe(false);
  });

  it("allows an empty visualPrompt (text-only mode) alongside a videoDescription", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 2,
      order: 1,
      visualPrompt: "",
      videoDescription: "镜头缓推，人物前倾",
    });
    expect(row.visualPrompt).toBe("");
    expect(row.videoDescription).toBe("镜头缓推，人物前倾");
  });
});

describe("StoryboardRowInputSchema backward compat", () => {
  it("accepts the deprecated associateAssetsIds field name and normalises to associatedAssetsIds", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      order: 0,
      visualPrompt: "test",
      associateAssetsIds: ["old_a1", "old_a2"],
    });
    expect(row.associatedAssetsIds).toEqual(["old_a1", "old_a2"]);
    expect((row as Record<string, unknown>).associateAssetsIds).toBeUndefined();
  });

  it("prefers associatedAssetsIds when both old and new field names are present", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      order: 0,
      visualPrompt: "test",
      associateAssetsIds: ["old"],
      associatedAssetsIds: ["new"],
    });
    expect(row.associatedAssetsIds).toEqual(["new"]);
  });
});

describe("storyboardRowInputToWriteRow", () => {
  it("routes enum fields through videoDesc so normalize keeps them lossless", () => {
    const input = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      order: 0,
      durationSec: 4,
      visualPrompt: "图像提示词",
      videoDescription: "视频运动描述",
      shotSize: "medium_close",
      cameraMovement: "static",
      scene: "大殿",
      characterAction: "嘴角上扬",
      soundEffects: ["空旷回声"],
      emotion: "冷傲",
      associatedAssetsIds: ["a1", "a2"],
    });
    const writeRow = storyboardRowInputToWriteRow(input);
    const normalized = normalizeStoryboardInput(writeRow, 0);

    // medium_close must NOT be re-classified to close_up by the string normalizer.
    expect(normalized.videoDesc.shotSize).toBe("medium_close");
    expect(normalized.videoDesc.cameraMovement).toBe("static");
    // videoDescription maps to videoDesc.visual (the motion text), distinct from visualPrompt.
    expect(normalized.videoDesc.visual).toBe("视频运动描述");
    expect(normalized.visualPrompt).toBe("图像提示词");
    expect(normalized.videoDesc.scene).toBe("大殿");
    expect(normalized.videoDesc.characterAction).toBe("嘴角上扬");
    expect(normalized.durationSec).toBe(4);
  });

  it("preserves an explicit dialogue array and otherwise derives from subtitle", () => {
    const withDialogue = storyboardRowInputToWriteRow(
      StoryboardRowInputSchema.parse({
        sceneNo: 1,
        order: 0,
        visualPrompt: "x",
        subtitle: "苏晚卿：还有你当宝贝的青云令",
        dialogue: [{ speaker: "苏晚卿", line: "还有你当宝贝的青云令" }],
      }),
    );
    expect(normalizeStoryboardInput(withDialogue, 0).videoDesc.dialogue).toEqual([
      { characterAssetId: null, speaker: "苏晚卿", line: "还有你当宝贝的青云令", kind: "dialogue" },
    ]);

    const noDialogue = storyboardRowInputToWriteRow(
      StoryboardRowInputSchema.parse({
        sceneNo: 1,
        order: 0,
        visualPrompt: "x",
        subtitle: "苏晚卿：你来了",
      }),
    );
    const derived = normalizeStoryboardInput(noDialogue, 0).videoDesc.dialogue;
    expect(derived?.[0]?.line).toBe("你来了");
    expect(derived?.[0]?.speaker).toBe("苏晚卿");
  });
});

/** The ids the visual-continuity fixture links to one shot, in join order. */
const PROJECTED_IDS = [
  "scene_station_day",
  "drv_lin_raincoat",
  "char_qiao",
  "prop_brass_key",
] as const;

const blockingLayout = {
  version: 1,
  stage: { widthM: 12, depthM: 8 },
  actors: [
    { id: "actor_lin", assetId: "char_lin", label: "林砚", x: 2, y: 3, facingDeg: 90 },
    { id: "actor_qiao", assetId: "char_qiao", label: "乔", x: 6, y: 4, facingDeg: 270 },
  ],
  camera: { x: 1, y: 1.5, heightM: 1.6, facingDeg: 0, shotSize: "medium", endPose: null },
};

const continuityState = {
  version: 1 as const,
  timeOfDay: "day",
  weather: "rain",
  characters: [
    {
      characterAssetId: "char_lin",
      costume: { assetId: "drv_lin_raincoat", description: "黄色雨衣" },
      injury: "左手划伤",
      heldPropAssetIds: ["prop_brass_key"],
    },
  ],
  predecessorStoryboardId: null,
  allowedChanges: [{ field: "characters.char_lin.heldPropAssetIds", reason: "林砚拾起黄铜钥匙" }],
};

/** A complete structured row: scene + derived character binding + prop + state. */
const structuredRow = {
  sceneNo: 1,
  order: 0,
  durationSec: 4,
  visualPrompt: "旧站台上寻找钥匙",
  scene: "旧火车站·白昼",
  sceneAssetId: "scene_station_day",
  characterBindings: [
    {
      characterAssetId: "char_lin",
      effectiveAssetId: "drv_lin_raincoat",
      effectiveAssetKind: "derived_asset",
      stateNote: "黄色雨衣，左手有伤",
    },
    { characterAssetId: "char_qiao", effectiveAssetKind: "asset" },
  ],
  propAssetIds: ["prop_brass_key"],
  blocking: blockingLayout,
  continuityState,
};

const baseRow = { sceneNo: 1, order: 0, visualPrompt: "test" };

describe("StoryboardRowInputSchema structured asset references", () => {
  it("projects associatedAssetsIds in scene → characters → props order", () => {
    const row = StoryboardRowInputSchema.parse(structuredRow);

    expect(row.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
    expect(row.sceneAssetId).toBe("scene_station_day");
    expect(row.characterBindings).toEqual([
      {
        characterAssetId: "char_lin",
        effectiveAssetId: "drv_lin_raincoat",
        effectiveAssetKind: "derived_asset",
        stateNote: "黄色雨衣，左手有伤",
      },
      { characterAssetId: "char_qiao", effectiveAssetKind: "asset", stateNote: "" },
    ]);
    expect(row.propAssetIds).toEqual(["prop_brass_key"]);
    expect(row.blocking).toEqual(blockingLayout);
    expect(row.continuityState).toEqual(continuityState);
  });

  it("follows input order deterministically (no sorting) and is repeatable", () => {
    const reversed = StoryboardRowInputSchema.parse({
      ...structuredRow,
      characterBindings: [...structuredRow.characterBindings].reverse(),
    });
    expect(reversed.associatedAssetsIds).toEqual([
      "scene_station_day",
      "char_qiao",
      "drv_lin_raincoat",
      "prop_brass_key",
    ]);

    const first = StoryboardRowInputSchema.parse(structuredRow).associatedAssetsIds;
    const second = StoryboardRowInputSchema.parse(structuredRow).associatedAssetsIds;
    expect(second).toEqual(first);
    // The exported helper is the single projection rule the write path reuses.
    expect(
      projectStoryboardRowAssociatedAssetIds({
        sceneAssetId: "b_scene",
        characterBindings: [
          { characterAssetId: "a_char", effectiveAssetKind: "asset", stateNote: "" },
        ],
        propAssetIds: ["c_prop", "b_scene"],
      }),
    ).toEqual(["b_scene", "a_char", "c_prop"]);
  });

  it("dedupes an id named by more than one structured field at its first position", () => {
    const row = StoryboardRowInputSchema.parse({
      ...structuredRow,
      propAssetIds: ["prop_brass_key", "scene_station_day", "char_qiao"],
    });
    expect(row.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
  });

  it("keeps an explicit associatedAssetsIds that agrees with the projection", () => {
    const row = StoryboardRowInputSchema.parse({
      ...structuredRow,
      associatedAssetsIds: [...PROJECTED_IDS],
    });
    expect(row.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
  });

  it("accepts the legacy associateAssetsIds spelling when it agrees with the projection", () => {
    const row = StoryboardRowInputSchema.parse({
      ...structuredRow,
      associateAssetsIds: [...PROJECTED_IDS],
    });
    expect(row.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
    expect((row as Record<string, unknown>).associateAssetsIds).toBeUndefined();
  });

  it("rejects an explicit associatedAssetsIds that conflicts with the projection", () => {
    const cases: string[][] = [
      // reordered
      ["char_qiao", "scene_station_day", "drv_lin_raincoat", "prop_brass_key"],
      // missing the projected prop
      ["scene_station_day", "drv_lin_raincoat", "char_qiao"],
      // extra id the structured fields do not justify
      [...PROJECTED_IDS, "ast_extra"],
      // claims no assets while naming a scene
      [],
    ];
    for (const associatedAssetsIds of cases) {
      const result = StoryboardRowInputSchema.safeParse({ ...structuredRow, associatedAssetsIds });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(
          (candidate) => candidate.path.join(".") === "associatedAssetsIds",
        );
        expect(issue?.message).toContain("conflicts with the structured references");
        expect(issue?.message).toContain(
          "[scene_station_day, drv_lin_raincoat, char_qiao, prop_brass_key]",
        );
      }
    }
  });

  it("rejects duplicate characterAssetId entries instead of silently deduping them", () => {
    const result = StoryboardRowInputSchema.safeParse({
      ...structuredRow,
      characterBindings: [
        { characterAssetId: "char_qiao", effectiveAssetKind: "asset" },
        { characterAssetId: "char_lin", effectiveAssetKind: "asset" },
        { characterAssetId: "char_lin", effectiveAssetKind: "asset" },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((candidate) =>
        candidate.message.startsWith("duplicate characterBindings[].characterAssetId"),
      );
      expect(issue?.message).toContain("char_lin");
      // The issue path is the repair hint the agent host reports per field.
      expect(issue?.path).toEqual(["characterBindings", 2, "characterAssetId"]);
    }
  });

  it("rejects duplicate propAssetIds entries instead of silently deduping them", () => {
    const result = StoryboardRowInputSchema.safeParse({
      ...structuredRow,
      propAssetIds: ["prop_brass_key", "prop_brass_key"],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((candidate) =>
        candidate.message.startsWith("duplicate propAssetIds"),
      );
      expect(issue?.message).toBe("duplicate propAssetIds: prop_brass_key");
      expect(issue?.path).toEqual(["propAssetIds", 1]);
    }
  });

  it("projects the derived effective asset and rejects a contradictory kind", () => {
    const derivedOnly = StoryboardRowInputSchema.parse({
      ...structuredRow,
      associatedAssetsIds: undefined,
      sceneAssetId: undefined,
      propAssetIds: [],
      characterBindings: [
        {
          characterAssetId: "char_lin",
          effectiveAssetId: "drv_lin_raincoat",
          effectiveAssetKind: "derived_asset",
        },
      ],
    });
    // The derived variant is what the joins reference — never the base identity.
    expect(derivedOnly.associatedAssetsIds).toEqual(["drv_lin_raincoat"]);

    const baseBecauseIdAbsent = StoryboardRowInputSchema.parse({
      ...baseRow,
      characterBindings: [{ characterAssetId: "char_lin", effectiveAssetKind: "asset" }],
    });
    expect(baseBecauseIdAbsent.associatedAssetsIds).toEqual(["char_lin"]);

    const kindWithoutId = StoryboardRowInputSchema.safeParse({
      ...baseRow,
      characterBindings: [{ characterAssetId: "char_lin", effectiveAssetKind: "derived_asset" }],
    });
    expect(kindWithoutId.success).toBe(false);
    if (!kindWithoutId.success) {
      expect(kindWithoutId.error.issues[0]?.message).toContain(
        'must be "asset" when effectiveAssetId is absent',
      );
    }

    const selfContradiction = StoryboardRowInputSchema.safeParse({
      ...baseRow,
      characterBindings: [
        {
          characterAssetId: "char_lin",
          effectiveAssetId: "char_lin",
          effectiveAssetKind: "derived_asset",
        },
      ],
    });
    expect(selfContradiction.success).toBe(false);
    if (!selfContradiction.success) {
      expect(selfContradiction.error.issues[0]?.message).toContain(
        "names characterAssetId as its effectiveAssetId",
      );
    }
  });

  it("requires effectiveAssetKind and rejects unknown binding fields", () => {
    const missingKind = StoryboardRowInputSchema.safeParse({
      ...baseRow,
      characterBindings: [{ characterAssetId: "char_lin" }],
    });
    expect(missingKind.success).toBe(false);
    if (!missingKind.success) {
      expect(missingKind.error.issues[0]?.message).toContain("effectiveAssetKind is required");
    }

    const unknownField = StoryboardRowInputSchema.safeParse({
      ...baseRow,
      characterBindings: [
        { characterAssetId: "char_lin", effectiveAssetKind: "asset", characterName: "林砚" },
      ],
    });
    expect(unknownField.success).toBe(false);
  });

  it("parses a legacy row without any structured references unchanged", () => {
    const row = StoryboardRowInputSchema.parse(baseRow);
    expect(row.associatedAssetsIds).toEqual([]);
    expect(row.sceneAssetId).toBeUndefined();
    expect(row.characterBindings).toEqual([]);
    expect(row.propAssetIds).toEqual([]);
    expect(row.blocking).toBeUndefined();
    expect(row.continuityState).toBeUndefined();

    const withLegacyList = StoryboardRowInputSchema.parse({
      ...baseRow,
      associateAssetsIds: ["old_a1", "old_a1"],
    });
    // No structured references: the legacy list is passed through verbatim.
    expect(withLegacyList.associatedAssetsIds).toEqual(["old_a1", "old_a1"]);
  });
});

describe("StoryboardRowInputSchema blocking", () => {
  it("accepts the shared blocking layout and the empty 'no blocking' value", () => {
    expect(
      StoryboardRowInputSchema.parse({ ...baseRow, blocking: blockingLayout }).blocking,
    ).toEqual(blockingLayout);
    expect(StoryboardRowInputSchema.parse({ ...baseRow, blocking: {} }).blocking).toEqual({});
  });

  it("rejects an invalid blocking layout through the shared schema", () => {
    const duplicateActors = StoryboardRowInputSchema.safeParse({
      ...baseRow,
      blocking: {
        ...blockingLayout,
        actors: [blockingLayout.actors[0], blockingLayout.actors[0]],
      },
    });
    expect(duplicateActors.success).toBe(false);
    if (!duplicateActors.success) {
      // The shared union schema reports the failure (either branch's issues).
      expect(duplicateActors.error.issues.some((issue) => issue.path[0] === "blocking")).toBe(true);
    }

    expect(
      StoryboardRowInputSchema.safeParse({
        ...baseRow,
        blocking: { ...blockingLayout, stage: { widthM: 0, depthM: 8 } },
      }).success,
    ).toBe(false);
    expect(
      StoryboardRowInputSchema.safeParse({
        ...baseRow,
        blocking: { version: 1, camera: blockingLayout.camera },
      }).success,
    ).toBe(false);
  });
});

describe("StoryboardRowInputSchema continuityState", () => {
  it("round-trips the shared versioned continuity state", () => {
    const row = StoryboardRowInputSchema.parse({ ...baseRow, continuityState });
    expect(row.continuityState).toEqual(continuityState);
  });

  it("keeps {} as the legal unavailable state and rejects unsupported shapes", () => {
    expect(
      StoryboardRowInputSchema.parse({ ...baseRow, continuityState: {} }).continuityState,
    ).toEqual({});
    // A populated state must declare its version (the shared schema owns this).
    expect(
      StoryboardRowInputSchema.safeParse({ ...baseRow, continuityState: { timeOfDay: "day" } })
        .success,
    ).toBe(false);
    expect(
      StoryboardRowInputSchema.safeParse({
        ...baseRow,
        continuityState: { version: 2, timeOfDay: "day" },
      }).success,
    ).toBe(false);
    expect(
      StoryboardRowInputSchema.safeParse({
        ...baseRow,
        continuityState: {
          ...continuityState,
          allowedChanges: [{ field: "weather", reason: "" }],
        },
      }).success,
    ).toBe(false);
  });
});

describe("storyboardRowInputToWriteRow structured refs", () => {
  it("keeps structured refs on the row and routes continuityState into videoDesc", () => {
    const writeRow = storyboardRowInputToWriteRow(StoryboardRowInputSchema.parse(structuredRow));

    expect(writeRow.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
    expect(writeRow.sceneAssetId).toBe("scene_station_day");
    expect(writeRow.characterBindings).toEqual([
      {
        characterAssetId: "char_lin",
        effectiveAssetId: "drv_lin_raincoat",
        effectiveAssetKind: "derived_asset",
        stateNote: "黄色雨衣，左手有伤",
      },
      { characterAssetId: "char_qiao", effectiveAssetKind: "asset", stateNote: "" },
    ]);
    expect(writeRow.propAssetIds).toEqual(["prop_brass_key"]);
    expect(writeRow.blocking).toEqual(blockingLayout);
    expect((writeRow.videoDesc as Record<string, unknown>).continuityState).toEqual(
      continuityState,
    );

    // continuityState must survive the legacy normalize step that rewrites videoDesc.
    const normalized = normalizeStoryboardInput(writeRow, 0);
    expect(normalized.videoDesc.continuityState).toEqual(continuityState);
    expect(normalized.videoDesc.scene).toBe("旧火车站·白昼");
  });

  it("omits absent structured refs so a legacy row stays legacy-shaped", () => {
    const writeRow = storyboardRowInputToWriteRow(StoryboardRowInputSchema.parse(baseRow));
    expect("sceneAssetId" in writeRow).toBe(false);
    expect("characterBindings" in writeRow).toBe(false);
    expect("propAssetIds" in writeRow).toBe(false);
    expect("blocking" in writeRow).toBe(false);
    expect(writeRow.associatedAssetsIds).toEqual([]);
    expect((writeRow.videoDesc as Record<string, unknown>).continuityState).toBeUndefined();
  });
});
