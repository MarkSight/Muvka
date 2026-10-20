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

  it("rounds fractional shot durations to one decimal", () => {
    // 模型按「总时长 ÷ 镜数」会写出 5.166666666666667；落库前取到 0.1 秒，否则 56px 的时长列会被撑破。
    expect(normalizeStoryboardInput({ durationSec: 5.166666666666667 }, 0).durationSec).toBe(5.2);
    expect(normalizeStoryboardInput({ duration: 5.44 }, 0).durationSec).toBe(5.4);
    expect(normalizeStoryboardInput({ durationSec: 0.04 }, 0).durationSec).toBe(0.1);
    expect(normalizeStoryboardInput({}, 0).durationSec).toBe(3);
    // 非正数与非法值保持既有语义：交给下游轨道兜底，不在这里假装成 0.1 秒。
    expect(normalizeStoryboardInput({ durationSec: 0 }, 0).durationSec).toBe(0);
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
