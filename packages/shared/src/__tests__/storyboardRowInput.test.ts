/**
 * 分镜行输入（`StoryboardRowInput`）的 schema、结构化资产引用投影与写行转换守护。
 *
 * 守护的契约：旧字段名 `associateAssetsIds` 已退役——入口把它当未知键剥离、不再归一到
 * `associatedAssetsIds`；行里显式声明的 `associatedAssetsIds` 必须与结构化字段推出的结果完全一致（顺序为
 * scene → characters → props，重复 id 取首个位置），不一致就报「conflicts with the structured
 * references」并附上期望数组；`characterBindings[].characterAssetId` 与 `propAssetIds` 的重复项
 * 直接拒收、不做静默去重，issue path 精确到元素（agent host 据此按字段报修复提示）；有派生
 * 资产时 join 引用派生 id，不用基础身份；`blocking` 与 `continuityState` 复用共享 schema
 * （空对象是合法的「不可用」值，有内容则必须带 version）；写行转换只带真正存在的结构化字段，
 * 缺省时保持旧行形状，且 `continuityState` 要活过旧的 normalize 改写。
 * fixture 的 `char_lin`、`scene_station_day` 等 id 是固定字面量，无时钟与随机依赖。
 */
import { describe, expect, it } from "vitest";
import { normalizeStoryboardInput } from "../storyboardInput.js";
import {
  StoryboardRowInputSchema,
  projectStoryboardRowAssociatedAssetIds,
  storyboardRowInputToWriteRow,
} from "../storyboardRowInput.js";

/** 每行必填的镜头语言字段；各用例展开它，只在被测字段上偏离。 */
const SHOT_BASICS = {
  shotSize: "medium",
  cameraMovement: "static",
  lighting: "室内日光，窗侧柔和自然光",
  cameraPosition: "与角色同高，位于桌子正前方偏左",
  axisNote: "",
} as const;

describe("StoryboardRowInputSchema", () => {
  it("rejects a row with no shot content", () => {
    const result = StoryboardRowInputSchema.safeParse({
      sceneNo: 1,
      ...SHOT_BASICS,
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
      ...SHOT_BASICS,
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

  it("requires shotSize, cameraMovement, lighting and cameraPosition on every row", () => {
    const complete = { ...SHOT_BASICS, sceneNo: 1, order: 0, visualPrompt: "x" };
    expect(StoryboardRowInputSchema.safeParse(complete).success).toBe(true);
    for (const key of ["shotSize", "cameraMovement", "lighting", "cameraPosition"] as const) {
      const { [key]: _omitted, ...rest } = complete;
      const result = StoryboardRowInputSchema.safeParse(rest);
      expect(result.success, `${key} must be required`).toBe(false);
    }
    // 空白字符串等同缺失，不能用来绕过必填。
    expect(StoryboardRowInputSchema.safeParse({ ...complete, lighting: "  " }).success).toBe(false);
  });

  it("requires axisNote once two or more characters share the frame", () => {
    const twoShot = {
      ...SHOT_BASICS,
      axisNote: "",
      sceneNo: 1,
      order: 0,
      visualPrompt: "x",
      characterBindings: [
        { characterAssetId: "a", effectiveAssetKind: "asset" },
        { characterAssetId: "b", effectiveAssetKind: "asset" },
      ],
    };
    const result = StoryboardRowInputSchema.safeParse(twoShot);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("axisNote");
    expect(
      StoryboardRowInputSchema.safeParse({ ...twoShot, axisNote: "A 画左朝右，B 画右朝左" })
        .success,
    ).toBe(true);
  });

  it("forwards lighting, cameraPosition and axisNote into videoDesc", () => {
    const writeRow = storyboardRowInputToWriteRow(
      StoryboardRowInputSchema.parse({
        ...SHOT_BASICS,
        axisNote: "A 画左朝右",
        sceneNo: 1,
        order: 0,
        visualPrompt: "x",
      }),
    );
    expect(writeRow.videoDesc).toMatchObject({
      lighting: SHOT_BASICS.lighting,
      cameraPosition: SHOT_BASICS.cameraPosition,
      axisNote: "A 画左朝右",
    });
  });

  it("accepts structured soundEffects and rejects the retired free-text shape", () => {
    const base = { ...SHOT_BASICS, sceneNo: 1, order: 0, visualPrompt: "x" };
    const row = StoryboardRowInputSchema.parse({
      ...base,
      soundEffects: [
        { text: "手机震动一次", category: "sfx.phone_ui", atSec: 1.5 },
        { text: "远处打桩闷响", category: "amb.construction_piling" },
      ],
    });
    expect(row.soundEffects[0]).toEqual({
      text: "手机震动一次",
      category: "sfx.phone_ui",
      atSec: 1.5,
    });
    expect(row.soundEffects[1]?.atSec).toBeUndefined();
    // 旧自由文本数组不再兼容。
    expect(StoryboardRowInputSchema.safeParse({ ...base, soundEffects: ["雨声"] }).success).toBe(
      false,
    );
    expect(
      StoryboardRowInputSchema.safeParse({
        ...base,
        soundEffects: [{ text: "x", category: "not_a_category" }],
      }).success,
    ).toBe(false);
    expect(
      StoryboardRowInputSchema.safeParse({
        ...base,
        soundEffects: [{ text: "x", category: "sfx.door", atSec: -1 }],
      }).success,
    ).toBe(false);
  });

  it("rejects a non-enum shotSize so the model gets a recoverable error", () => {
    const result = StoryboardRowInputSchema.safeParse({
      sceneNo: 1,
      ...SHOT_BASICS,
      order: 0,
      visualPrompt: "x",
      shotSize: "近景",
    });
    expect(result.success).toBe(false);
  });

  it("allows an empty visualPrompt (text-only mode) alongside a videoDescription", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 2,
      ...SHOT_BASICS,
      order: 1,
      visualPrompt: "",
      videoDescription: "镜头缓推，人物前倾",
    });
    expect(row.visualPrompt).toBe("");
    expect(row.videoDescription).toBe("镜头缓推，人物前倾");
  });
});

describe("StoryboardRowInputSchema retired spelling", () => {
  it("strips the retired associateAssetsIds field name instead of normalising it", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      ...SHOT_BASICS,
      order: 0,
      visualPrompt: "test",
      associateAssetsIds: ["old_a1", "old_a2"],
    });
    // 旧拼写已退役：字段被当作未知键剥离，行上不产生任何关联资产列表。
    expect(row.associatedAssetsIds).toEqual([]);
    expect((row as Record<string, unknown>).associateAssetsIds).toBeUndefined();
  });

  it("honours associatedAssetsIds and ignores a retired associateAssetsIds given alongside", () => {
    const row = StoryboardRowInputSchema.parse({
      sceneNo: 1,
      ...SHOT_BASICS,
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
      ...SHOT_BASICS,
      order: 0,
      durationSec: 4,
      visualPrompt: "图像提示词",
      videoDescription: "视频运动描述",
      shotSize: "medium_close",
      cameraMovement: "static",
      scene: "大殿",
      characterAction: "嘴角上扬",
      soundEffects: [{ text: "空旷回声", category: "amb.room_tone" }],
      emotion: "冷傲",
      associatedAssetsIds: ["a1", "a2"],
    });
    const writeRow = storyboardRowInputToWriteRow(input);
    const normalized = normalizeStoryboardInput(writeRow, 0);

    // medium_close 不得被字符串归一化改成 close_up。
    expect(normalized.videoDesc.shotSize).toBe("medium_close");
    expect(normalized.videoDesc.cameraMovement).toBe("static");
    // videoDescription 落到 videoDesc.visual（运动描述），与 visualPrompt 是两回事。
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
        ...SHOT_BASICS,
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
        ...SHOT_BASICS,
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

/** 视觉连续性 fixture 挂到一个镜头上的 id，按 join 顺序。 */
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

/** 一条完整的结构化行：场景 + 派生角色绑定 + 道具 + 连续性状态。 */
const structuredRow = {
  sceneNo: 1,
  ...SHOT_BASICS,
  axisNote: "林砚画左朝右，乔画右朝左",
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

const baseRow = {
  ...SHOT_BASICS,
  axisNote: "林砚画左朝右，乔画右朝左",
  sceneNo: 1,
  order: 0,
  visualPrompt: "test",
};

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
    // 导出的 helper 是写路径复用的唯一投影规则。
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

  it("ignores the retired associateAssetsIds spelling and projects from structured references", () => {
    // 若旧拼写仍被归一，这个与投影冲突的列表会让解析失败；剥离后解析通过，列表完全来自结构化字段投影。
    const row = StoryboardRowInputSchema.parse({
      ...structuredRow,
      associateAssetsIds: ["ast_not_projected"],
    });
    expect(row.associatedAssetsIds).toEqual([...PROJECTED_IDS]);
    expect((row as Record<string, unknown>).associateAssetsIds).toBeUndefined();
  });

  it("rejects an explicit associatedAssetsIds that conflicts with the projection", () => {
    const cases: string[][] = [
      // 顺序被打乱
      ["char_qiao", "scene_station_day", "drv_lin_raincoat", "prop_brass_key"],
      // 少了投影出来的道具
      ["scene_station_day", "drv_lin_raincoat", "char_qiao"],
      // 多了一个结构化字段解释不了的 id
      [...PROJECTED_IDS, "ast_extra"],
      // 声明了场景却声称没有任何资产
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
      // issue path 就是 agent host 按字段报出的修复提示。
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
    // join 引用的是派生版本，绝不是基础身份。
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

    const withRetiredList = StoryboardRowInputSchema.parse({
      ...baseRow,
      associateAssetsIds: ["old_a1", "old_a1"],
    });
    // 旧拼写被剥离：无结构化引用时行上也不携带任何关联资产列表。
    expect(withRetiredList.associatedAssetsIds).toEqual([]);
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
      // 失败由共享的联合 schema 报出（两个分支的 issues 都算）。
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
    // 有内容的 state 必须声明 version（这条规则由共享 schema 负责）。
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

    // continuityState 必须活过会重写 videoDesc 的旧 normalize 步骤。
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

// 对应 docs/fixlog/2026-10-20-已有分镜自动修订.md。
it("regression: 原镜头ID必须穿过专用工具schema与写入投影（2026-10-20）", () => {
  const row = StoryboardRowInputSchema.parse({
    ...SHOT_BASICS,
    id: "shot-existing",
    sceneNo: 1,
    order: 0,
    visualPrompt: "人物走向入口",
  });
  expect(storyboardRowInputToWriteRow(row)).toHaveProperty("id", "shot-existing");
});
