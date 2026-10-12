/**
 * 角色音色描述模板（D-404 第 1 步，`promptGeneration.ts` 的导出）：纯函数，不调用模型。
 *
 * 规格：
 *   1. 提示词只带角色设定里的事实（性别、年龄、身份、性格、说话风格、资产描述），要求中文输出、禁止真人姓名。
 *   2. 输出校验：空文本、过短、过长、含模仿真人的表述（「模仿 / 声线如 / 像某某明星」）一律不合格，给稳定原因；
 *      「像丝绸般柔滑」这类比喻不算模仿。
 */
import { describe, expect, it } from "vitest";
import { buildVoiceDescriptionPrompt, validateVoiceDescription } from "./promptGeneration";

describe("buildVoiceDescriptionPrompt", () => {
  it("带上角色设定事实并要求中文、禁止真人姓名", () => {
    const { system, user } = buildVoiceDescriptionPrompt({
      name: "林晚",
      gender: "女",
      age: "31岁",
      identity: "前产品经理",
      personality: "理性克制",
      speechStyle: "语速偏快，句尾下沉",
      description: "短发，干练",
    });

    expect(system).toContain("中文");
    expect(system).toContain("真人");
    for (const fact of [
      "林晚",
      "女",
      "31岁",
      "前产品经理",
      "理性克制",
      "语速偏快，句尾下沉",
      "短发，干练",
    ]) {
      expect(user).toContain(fact);
    }
  });
});

describe("validateVoiceDescription", () => {
  it("合格的描述通过（去首尾空白）", () => {
    const text = "  三十岁上下的女声，音色清亮偏冷，语速适中偏快，情绪克制，普通话标准。 ";

    expect(validateVoiceDescription(text)).toEqual({ ok: true, text: text.trim() });
  });

  it.each([
    ["", "empty"],
    ["女声", "too_short"],
    ["清亮的女声，".repeat(80), "too_long"],
    ["模仿某位歌手的声线，低沉沙哑的女声，语速缓慢。", "imitation"],
    ["声线如某某明星，温柔的女声，语速缓慢，情绪平静。", "imitation"],
    ["音色像一位著名配音演员，温柔的女声，语速缓慢。", "imitation"],
  ])("%j 不合格：%s", (text, reason) => {
    expect(validateVoiceDescription(text)).toEqual({ ok: false, reason });
  });

  it("「像丝绸般柔滑」这类比喻不算模仿真人", () => {
    expect(
      validateVoiceDescription("音色像丝绸般柔滑的女声，语速缓慢，情绪温和，普通话。").ok,
    ).toBe(true);
  });
});
