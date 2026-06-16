import { describe, expect, it } from "vitest";
import { normalizeStoryboardInput } from "../storyboardInput.js";

describe("normalizeStoryboardInput", () => {
  it("maps storyboard-table skill row fields into canonical storyboard fields", () => {
    const row = normalizeStoryboardInput(
      {
        shot: "S4-2",
        scene: "Sc4-街道长椅",
        shotType: "特写",
        camera: "固定",
        duration: 6,
        characters: "苏明",
        action: "勺子送进嘴里。表情凝固。",
        dialogue: "苏明：这什么味儿啊……",
        videoDescription: "面部特写，勺子入口的瞬间表情凝固，然后慢慢咀嚼。",
      },
      7,
    );

    expect(row.sceneNo).toBe(4);
    expect(row.order).toBe(1);
    expect(row.durationSec).toBe(6);
    expect(row.visualPrompt).toBe("面部特写，勺子入口的瞬间表情凝固，然后慢慢咀嚼。");
    expect(row.subtitle).toBe("苏明：这什么味儿啊……");
    expect(row.videoDesc).toMatchObject({
      visual: "面部特写，勺子入口的瞬间表情凝固，然后慢慢咀嚼。",
      scene: "Sc4-街道长椅",
      characterAction: "勺子送进嘴里。表情凝固。",
      dialogue: [{ speaker: "苏明", line: "这什么味儿啊……", kind: "dialogue" }],
    });
  });

  it("keeps canonical fields when they are already present", () => {
    const row = normalizeStoryboardInput(
      {
        sceneNo: 2,
        order: 3,
        durationSec: 4,
        visualPrompt: "已有画面",
        subtitle: "已有台词",
        videoDesc: { visual: "已有视频描述", scene: "已有场景" },
      },
      0,
    );

    expect(row).toMatchObject({
      sceneNo: 2,
      order: 3,
      durationSec: 4,
      visualPrompt: "已有画面",
      subtitle: "已有台词",
      videoDesc: { visual: "已有视频描述", scene: "已有场景" },
    });
  });

  it("uses structured video description text instead of stringifying objects", () => {
    const row = normalizeStoryboardInput(
      {
        shot: "S1-1",
        prompt: {
          visual: "厨房里烤鸭滋滋冒油。",
          characterAction: "苏明转动烤架。",
        },
        videoDesc: {
          visual: "厨房里烤鸭滋滋冒油。",
          characterAction: "苏明转动烤架。",
        },
      },
      0,
    );

    expect(row.visualPrompt).toBe("厨房里烤鸭滋滋冒油。");
    expect(row.videoDesc.visual).toBe("厨房里烤鸭滋滋冒油。");
    expect(row.videoDesc.characterAction).toBe("苏明转动烤架。");
  });
});
