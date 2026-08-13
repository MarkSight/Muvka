import { describe, expect, it } from "vitest";
import { joinNegativeSegment, splitNegativeSegment } from "../negativePromptSegment";
import {
  REFERENCE_STRENGTH_DEFAULT,
  referenceStrengthPhrase,
  slotsToText,
  textToSlots,
} from "../promptSlots";
import { ImageModelDefSchema, VideoModelDefSchema } from "../provider";

describe("D-020 negativePromptSegment 往返不变量", () => {
  it("split(join(m, n)) 恒等于 {main: m, negative: n}", () => {
    const main = "一个角色在雨中奔跑，镜头跟随。";
    const negative = "不要模糊，不要低质量";
    expect(splitNegativeSegment(joinNegativeSegment(main, negative))).toEqual({
      main,
      negative,
    });
  });

  it("negative 为空时 join 不追加分隔块", () => {
    const main = "纯文本没有负面段";
    expect(joinNegativeSegment(main, "")).toBe(main);
  });

  it("旧数据（无分隔标记）按没有负面提示词处理", () => {
    expect(splitNegativeSegment("旧文本，不含分隔符")).toEqual({
      main: "旧文本，不含分隔符",
      negative: "",
    });
  });

  it("negative 内容中的分隔符字面量被转义/读出反转义（往返安全）", () => {
    const tricky = "不要出现\n---negative---\n标记";
    const joined = joinNegativeSegment("main", tricky);
    const round = splitNegativeSegment(joined);
    expect(round.negative).toBe(tricky);
    expect(round.main).toBe("main");
  });
});

describe("D-010~D-012 promptSlots 序列化/解析", () => {
  it("slotsToText 按固定顺序拼接，中间空槽位以空段占位、尾部空槽位不输出", () => {
    expect(slotsToText({ subject: "少女", scene: "夜晚的街道", style: "赛博朋克" })).toBe(
      "少女，，夜晚的街道，，赛博朋克",
    );
    expect(slotsToText({ subject: "少女", action: "回头" })).toBe("少女，回头");
  });

  it("textToSlots(slotsToText(s)).slots 恒等于 s（槽位→文本→槽位往返）", () => {
    const slots = { subject: "少女", action: "回头", camera: "特写", style: "赛博朋克" };
    expect(textToSlots(slotsToText(slots)).slots).toEqual(slots);
    expect(textToSlots(slotsToText(slots)).ok).toBe(true);
  });

  it("过段文本解析失败返回 {slots: null, ok: false}（不产生半成品槽位）", () => {
    const tooLong = "a，b，c，d，e，f，g，h"; // 8 段 > 6 槽位
    expect(textToSlots(tooLong)).toEqual({ slots: null, ok: false });
  });

  it("空文本返回空槽位且 ok", () => {
    expect(textToSlots("")).toEqual({ slots: {}, ok: true });
  });
});

describe("D-025 referenceStrengthPhrase 三档语义", () => {
  it("默认档位是 medium", () => {
    expect(REFERENCE_STRENGTH_DEFAULT).toBe("medium");
  });

  it("三档各有非空短语", () => {
    for (const strength of ["low", "medium", "high"] as const) {
      expect(referenceStrengthPhrase(strength).trim().length).toBeGreaterThan(0);
    }
  });
});

describe("D-016/D-022 provider 能力声明字段默认值（保守不假设）", () => {
  it("ImageModelDefSchema 未声明时默认 supportsNegativePrompt=false / promptLanguage=auto / referenceStrengthSupported=false", () => {
    const parsed = ImageModelDefSchema.parse({
      kind: "image",
      name: "x",
      modelName: "x",
      modes: ["text"],
      aspectRatios: ["1:1"],
    });
    expect(parsed.supportsNegativePrompt).toBe(false);
    expect(parsed.promptLanguage).toBe("auto");
    expect(parsed.referenceStrengthSupported).toBe(false);
  });

  it("VideoModelDefSchema 同上，且声明 true 时保留", () => {
    const parsed = VideoModelDefSchema.parse({
      kind: "video",
      name: "x",
      modelName: "x",
      promptFormat: "first_frame",
      maxReferenceImages: 1,
      supportsAudio: false,
      durations: [5],
      resolutions: ["720p"],
      supportsNegativePrompt: true,
    });
    expect(parsed.supportsNegativePrompt).toBe(true);
    expect(parsed.promptLanguage).toBe("auto");
  });
});
