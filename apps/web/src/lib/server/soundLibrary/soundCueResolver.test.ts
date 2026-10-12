import { describe, expect, it } from "vitest";
import { resolveSoundCues } from "./soundCueResolver";

const cats = (r: ReturnType<typeof resolveSoundCues>) => r.cues.map((c) => c.category);

describe("resolveSoundCues（D-415，结构化输入）", () => {
  it("B-415-multi：窗外打桩与手机震动两条结构化音效各按自己的排布", () => {
    const r = resolveSoundCues({
      effects: [
        { text: "窗外工地打桩机闷响", category: "amb.construction_piling" },
        { text: "手机震动一次", category: "sfx.phone_ui", atSec: 1.2 },
      ],
    });
    expect(cats(r)).toEqual(["amb.construction_piling", "sfx.phone_ui"]);
    expect(r.cues[0]).toMatchObject({
      layer: "ambient",
      repeat: "bed",
      level: "default",
      atSec: null,
    });
    expect(r.cues[1]).toMatchObject({ layer: "sfx", repeat: "one_shot", atSec: 1.2 });
    expect(r.warnings).toEqual([]);
  });

  it("B-415-silence：房间底噪类里只写「静」映射为最低档，不是数字静音", () => {
    const r = resolveSoundCues({ effects: [{ text: "静", category: "amb.room_tone" }] });
    expect(r.cues[0]).toMatchObject({
      category: "amb.room_tone",
      level: "lowest",
      source: "silence",
    });
  });

  it("房间底噪类的普通描述保持默认电平", () => {
    const r = resolveSoundCues({ effects: [{ text: "空旷回声", category: "amb.room_tone" }] });
    expect(r.cues[0]).toMatchObject({ level: "default", source: "explicit" });
  });

  it("B-415-unmapped：category 为 other 只给 sfx_unmapped 警示，不产出 cue", () => {
    const r = resolveSoundCues({
      effects: [{ text: "茶杯热气几乎无音的空感", category: "other" }],
    });
    expect(r.cues).toEqual([]);
    expect(r.warnings).toEqual([{ code: "sfx_unmapped", text: "茶杯热气几乎无音的空感" }]);
  });

  it("B-415-missing：类别存在但库里没有 passed 条目时给 sfx_missing，cue 仍保留", () => {
    const r = resolveSoundCues({
      effects: [
        { text: "纸张翻动声", category: "sfx.paper" },
        { text: "风扇嗡鸣", category: "amb.fan_hum" },
      ],
      availableCategories: new Set(["amb.fan_hum"]),
    });
    expect(cats(r)).toEqual(["sfx.paper", "amb.fan_hum"]);
    expect(r.warnings).toEqual([
      { code: "sfx_missing", text: "纸张翻动声", category: "sfx.paper" },
    ]);
  });

  it("不传 availableCategories 时不做库存检查", () => {
    expect(
      resolveSoundCues({ effects: [{ text: "纸张翻动声", category: "sfx.paper" }] }).warnings,
    ).toEqual([]);
  });

  it("天气里的雨 / 风补一张环境床，已有同类 cue 时不重复", () => {
    const withWeather = resolveSoundCues({ effects: [], weather: "夜雨" });
    expect(withWeather.cues[0]).toMatchObject({
      category: "amb.rain_thunder",
      source: "weather",
      repeat: "bed",
    });
    const dup = resolveSoundCues({
      effects: [{ text: "雨打高窗", category: "amb.rain_thunder" }],
      weather: "大雨",
    });
    expect(cats(dup)).toEqual(["amb.rain_thunder"]);
    expect(resolveSoundCues({ effects: [], weather: "晴" }).cues).toEqual([]);
  });

  it("空白文本的条目被忽略", () => {
    expect(resolveSoundCues({ effects: [{ text: "  ", category: "sfx.door" }] }).cues).toEqual([]);
  });
});
