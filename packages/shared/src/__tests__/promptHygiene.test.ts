import { describe, expect, it } from "vitest";
import {
  containsCjk,
  containsOpaqueId,
  safeEnglishVisible,
  splitStoryboardPromptSections,
  stripNegationClauses,
  stripReferenceBindings,
  stripScreenplayMarkers,
  visibleActionBeats,
} from "../promptHygiene.js";

// 以下夹具全部取自真实 E2E 项目（`.tmp/e2e-data`）的轨道提示词、分镜提示词与风格锚点原文。
const REAL_ACTION_OPENING = "(开篇)林晚靠窗低头凝视手机→拇指悬在键盘上方不落下→眼神发空";
const REAL_ACTION_CONTINUE = "(承接上镜:低头持手机)手机急震→林晚抬眼→压低声音开口→身体前倾";
const REAL_ACTION_DIALOGUE =
  "(承接上镜:苏澄举手机)苏澄: 继续补充岚序内部有人开始慌;林晚: 追问程叙;苏澄: 答下午还有岚序的会";
const REAL_STYLE_ANCHOR =
  "live-action cinematic photography, real human skin texture, contemporary urban China, high detail, no subtitles, no captions, no watermark, no title overlay, no UI elements";
const REAL_STYLE_PROSE_TAIL =
  "真人摄影高清画质，电影级画面质感，画面无字幕、无水印、无标题叠字、无UI元素。";
const REAL_BINDINGS =
  "The camera holds a static shot.\n\nReference bindings:\nPicture 1: mat_53d2e24c6fa19d53974a579433f513fa5ebbf9ee (first_frame;image;first_frame) subjects=ast_65f9517044144af1b351";

describe("containsCjk", () => {
  it("识别汉字、全角标点与假名，纯英文与数字为假", () => {
    expect(containsCjk("林晚")).toBe(true);
    expect(containsCjk("hello，world")).toBe(true);
    expect(containsCjk("カメラ")).toBe(true);
    expect(containsCjk("The camera holds a static shot, 24 fps.")).toBe(false);
  });
});

describe("containsOpaqueId", () => {
  it("识别内部对象 id 与 Reference bindings 块", () => {
    expect(containsOpaqueId("mat_53d2e24c6fa19d53974a579433f513fa5ebbf9ee")).toBe(true);
    expect(containsOpaqueId("subjects=ast_65f9517044144af1b351")).toBe(true);
    expect(containsOpaqueId("Reference bindings:\nPicture 1: x")).toBe(true);
    expect(containsOpaqueId("A woman sits in a taxi.")).toBe(false);
  });
});

describe("stripReferenceBindings", () => {
  it("去掉末尾的 Reference bindings 块，保留前面的正文", () => {
    expect(stripReferenceBindings(REAL_BINDINGS)).toBe("The camera holds a static shot.");
  });
  it("没有该块时原样返回", () => {
    expect(stripReferenceBindings("plain text")).toBe("plain text");
  });
});

describe("stripScreenplayMarkers", () => {
  it("去掉开篇与承接上镜标记（半角 / 全角括号）", () => {
    expect(stripScreenplayMarkers(REAL_ACTION_OPENING)).toBe(
      "林晚靠窗低头凝视手机→拇指悬在键盘上方不落下→眼神发空",
    );
    expect(stripScreenplayMarkers(REAL_ACTION_CONTINUE)).toBe(
      "手机急震→林晚抬眼→压低声音开口→身体前倾",
    );
    expect(stripScreenplayMarkers("（承接上镜：前倾开口后）车身启动")).toBe("车身启动");
  });
  it("不动正文里与标记无关的括号", () => {
    expect(stripScreenplayMarkers("林晚(31岁)低头")).toBe("林晚(31岁)低头");
  });
});

describe("visibleActionBeats", () => {
  it("按箭头拆成可见动作拍点，并去掉标记", () => {
    expect(visibleActionBeats(REAL_ACTION_OPENING)).toEqual([
      "林晚靠窗低头凝视手机",
      "拇指悬在键盘上方不落下",
      "眼神发空",
    ]);
  });
  it("丢弃「开口 / 说话」类拍点，它们会让视频模型真的开口说话", () => {
    expect(visibleActionBeats(REAL_ACTION_CONTINUE)).toEqual(["手机急震", "林晚抬眼", "身体前倾"]);
  });
  it("丢弃「名字: 台词」形态的整段", () => {
    expect(visibleActionBeats(REAL_ACTION_DIALOGUE)).toEqual([]);
  });
  it("引号里的话整段丢弃", () => {
    expect(visibleActionBeats("她说“你来了”→转身看窗外")).toEqual(["转身看窗外"]);
  });
  it("maxBeats 截断", () => {
    expect(visibleActionBeats(REAL_ACTION_OPENING, { maxBeats: 2 })).toEqual([
      "林晚靠窗低头凝视手机",
      "拇指悬在键盘上方不落下",
    ]);
  });
  it("空串与只有标记的串返回空数组", () => {
    expect(visibleActionBeats("")).toEqual([]);
    expect(visibleActionBeats("(开篇)")).toEqual([]);
  });
});

describe("stripNegationClauses", () => {
  it("剔除风格锚点里英文的 no … 项，保留正向项", () => {
    expect(stripNegationClauses(REAL_STYLE_ANCHOR)).toBe(
      "live-action cinematic photography, real human skin texture, contemporary urban China, high detail",
    );
  });
  it("剔除中文「画面无字幕、无水印…」子句，保留前面的正向子句", () => {
    const out = stripNegationClauses(REAL_STYLE_PROSE_TAIL);
    expect(out).not.toContain("字幕");
    expect(out).not.toContain("水印");
    expect(out).toContain("真人摄影高清画质");
    expect(out).toContain("电影级画面质感");
  });
  it("不误伤正文里普通的否定描述", () => {
    expect(stripNegationClauses("无强硬直射阳光，低反差冷调氛围")).toBe(
      "无强硬直射阳光，低反差冷调氛围",
    );
  });
});

describe("splitStoryboardPromptSections", () => {
  const stored = [
    "参考图：@[asset:ast_65f9517044144af1b351]",
    "画面事实：镜头静定；出租车后座；close_up；static；(开篇)林晚低头→眼神发空；车厢低鸣；关联对象：@[asset:ast_65f9517044144af1b351]",
    "【画面】特写构图，林晚坐于出租车后座。",
    "",
    "【光影】清晨阴天漫射光。",
  ].join("\n");
  it("拆出参考图行、画面事实行与正文", () => {
    const parts = splitStoryboardPromptSections(stored);
    expect(parts.references).toBe("@[asset:ast_65f9517044144af1b351]");
    expect(parts.facts).toContain("close_up");
    expect(parts.prose).toBe("【画面】特写构图，林晚坐于出租车后座。\n\n【光影】清晨阴天漫射光。");
  });
  it("没有头部三段时整串就是正文", () => {
    expect(splitStoryboardPromptSections("一只猫坐在窗边")).toEqual({
      references: "",
      facts: "",
      prose: "一只猫坐在窗边",
    });
  });
});

describe("safeEnglishVisible", () => {
  it("折叠空白后原样返回安全的英文可见描述", () => {
    expect(safeEnglishVisible("  The woman  looks up   from the phone. ")).toBe(
      "The woman looks up from the phone.",
    );
  });
  it("含中文、引号、括号、内部 id、对白动词或字幕词时作废", () => {
    for (const text of [
      "林晚 looks up",
      'She says "hello"',
      "She looks up (mid shot)",
      "Picture 1: mat_53d2e24c6fa19d53974a579433f513fa5ebbf9ee",
      "The woman speaks to the driver",
      "A man whispers in her ear",
      "Subtitles appear at the bottom",
    ]) {
      expect(safeEnglishVisible(text)).toBeUndefined();
    }
  });
  it("空串与 undefined 作废", () => {
    expect(safeEnglishVisible("")).toBeUndefined();
    expect(safeEnglishVisible(undefined)).toBeUndefined();
    expect(safeEnglishVisible(null)).toBeUndefined();
  });
});
