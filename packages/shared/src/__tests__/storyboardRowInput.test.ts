import { describe, expect, it } from "vitest";
import { normalizeStoryboardInput } from "../storyboardInput.js";
import { StoryboardRowInputSchema, storyboardRowInputToWriteRow } from "../storyboardRowInput.js";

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
