/**
 * 视频提示词渲染器与 provider 注册的守护（`buildVideoPrompt`、`matchVoice`、`ProviderRegistry`）。
 *
 * 守护的契约：每个 `VideoPromptFormat` 方言有自己的段落结构与图像顺序（`ltx_paragraph`
 * 的动作优先单段、`minimax_h3_reference` 的官方六段固定顺序与 `<Subject N>` 标签、
 * `seedance_2` 的 `--` 分段等）；LTX 词预算随时长放大，超预算时先砍场景细节、保住身份锁；
 * H3 没有负面提示词概念；空 desc 字段不得凭空补内容；重构前五个方言的输出逐字节冻结在
 * `baseline` 那条测试里。`matchVoice` 不得绑定性别不符的声音，`ProviderRegistry` 拒收
 * 不符合封闭 schema 的 def。
 * fixture 的 desc、assetNames 与 `/img/*.png` 都是固定字面量，无网络与时钟依赖。
 * @see docs/designs/2026-09-03-minimax-h3提示词适配.md
 * @see docs/designs/2026-08-06-游戏宣发视频制作流程设计.md（LTX 提示词预算）
 */
import { CameraMovement, ShotSize, type VideoDesc, VideoPromptFormat } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { ProviderRegistry } from "../registry.js";
import {
  buildVideoPrompt,
  ltxPromptWordBudget,
  registerVideoPromptRenderer,
} from "../videoPrompt.js";
import { matchVoice } from "../voiceMatch.js";

const desc: VideoDesc = {
  visual: "Lin Yan stands at the rooftop edge under rain",
  scene: "city rooftop at night, heavy rain",
  assetIds: ["ast_linyan", "ast_rooftop"],
  shotSize: "close_up",
  cameraMovement: "push_in",
  characterAction: "turns slowly toward the door",
  emotion: "cold fury",
  lighting: "neon backlight through rain",
  dialogue: [
    { characterAssetId: "ast_linyan", speaker: "Lin Yan", line: "You came.", kind: "dialogue" },
  ],
  soundEffects: [
    { text: "rain", category: "amb.rain_thunder" },
    { text: "distant thunder", category: "amb.rain_thunder" },
  ],
};

const base = {
  desc,
  assetNames: ["Lin Yan", "City rooftop"],
  durationSec: 5,
  styleFragment: "stylized 3D cinematic render",
};

describe("buildVideoPrompt", () => {
  it("exposes the LTX and H3 dialect names in the shared format contract", () => {
    expect(VideoPromptFormat.options).toEqual([
      "multi_reference",
      "first_frame",
      "first_last_frame",
      "seedance_2",
      "wan_2_6_single_image",
      "ltx_paragraph",
      "minimax_h3_reference",
      "minimax_h3_basic",
    ]);
  });

  it("dispatches a newly registered dialect through the renderer extension point", () => {
    const unregister = registerVideoPromptRenderer("ltx_paragraph", () => ({
      prompt: "registered dialect",
      images: [],
      durationSec: 5,
    }));
    try {
      expect(buildVideoPrompt("ltx_paragraph", base)).toEqual({
        format: "ltx_paragraph",
        prompt: "registered dialect",
        images: [],
        durationSec: 5,
      });
    } finally {
      unregister();
    }
  });

  it("regression: ltx_paragraph preserves identity/style in one action-first paragraph", () => {
    const built = buildVideoPrompt("ltx_paragraph", {
      ...base,
      styleFragment: "cinematic fantasy style",
      firstFramePath: "/img/kf1.png",
      supportsAudio: true,
    });
    expect(built.images).toEqual(["/img/kf1.png"]);
    expect(built.prompt).toMatch(/^Lin Yan immediately/);
    expect(built.prompt).toContain("cinematic fantasy style");
    expect(built.prompt).not.toMatch(/IDENTITY AND STYLE|SCENE AND SUBJECT|NEGATIVE/);
    expect(built.prompt).toContain("slow dolly in");
    expect(built.prompt).toContain('"You came."');
    expect(built.prompt).toContain("rain");
    expect(built.prompt).toContain("soft volume");
    expect(built.negativePrompt).toContain("morphing");
    expect(built.negativePrompt).toContain("temporal artifacts");
    expect(built.prompt).not.toMatch(/\b(?:sad|confused|angry)\b/i);
  });

  it("keeps the identity lock when scene detail exceeds its layered budget", () => {
    const identity = "hero identity lock silver hair amber eyes scarred left cheek";
    const built = buildVideoPrompt("ltx_paragraph", {
      ...base,
      styleFragment: identity,
      desc: {
        ...desc,
        scene: "ornate background detail ".repeat(80),
        lighting: "volumetric lighting detail ".repeat(80),
      },
    });

    expect(built.prompt).toContain(identity);
    expect(built.prompt).not.toContain("volumetric lighting detail");
    expect(built.prompt.split(/\s+/).length).toBeLessThanOrEqual(130);
  });

  it("merges and deduplicates caller negatives with stable LTX artifact negatives", () => {
    const built = buildVideoPrompt("ltx_paragraph", {
      ...base,
      negative: "flicker, readable text, flicker",
    });
    const negative = built.negativePrompt ?? "";
    expect(negative).toContain("readable text");
    expect(negative.match(/flicker/g)).toHaveLength(1);
    expect(negative).toContain("teleport");
  });

  it("scales the LTX budget with duration and omits unsupported audio", () => {
    expect([5, 8, 10].map(ltxPromptWordBudget)).toEqual([130, 160, 180]);
    const built = buildVideoPrompt("ltx_paragraph", base);
    expect(built.prompt).not.toContain("audio carries");
    expect(built.prompt).not.toContain('"You came."');
  });

  it("maps every shared shot-size and camera enum without a silent default", () => {
    for (const shotSize of ShotSize.options) {
      const built = buildVideoPrompt("ltx_paragraph", {
        ...base,
        desc: { ...desc, shotSize },
      });
      expect(built.prompt).not.toContain("undefined");
      expect(built.prompt).toContain("shows");
    }
    for (const cameraMovement of CameraMovement.options) {
      const built = buildVideoPrompt("ltx_paragraph", {
        ...base,
        desc: { ...desc, cameraMovement },
      });
      expect(built.prompt).not.toContain("undefined");
      expect(built.prompt).toContain("The camera");
    }
  });

  it("minimax_h3_reference emits the official six-section Ref2VA structure with <Subject N> tags", () => {
    const built = buildVideoPrompt("minimax_h3_reference", {
      ...base,
      durationSec: 6,
      referenceImagePaths: ["/img/linyan.png", "/img/rooftop.png", "/img/sword.png"],
    });

    expect(built.images).toEqual(["/img/linyan.png", "/img/rooftop.png", "/img/sword.png"]);

    // 六个官方段落，顺序固定，各自独占一行 "key:"。
    const sectionOrder = [
      "subject_definitions:",
      "summary:",
      "retention_analysis:",
      "detailed_description:",
      "overall_soundscape:",
      "non_diegetic_music:",
    ];
    let lastIndex = -1;
    for (const section of sectionOrder) {
      const index = built.prompt.indexOf(section);
      expect(index).toBeGreaterThan(lastIndex);
      lastIndex = index;
    }

    expect(built.prompt).toContain("<Subject 1> is Lin Yan, preserved from its reference image.");
    expect(built.prompt).toContain(
      "<Subject 2> is City rooftop, preserved from its reference image.",
    );
    expect(built.prompt).toContain(
      "<Subject 1> (appears in [Shot 1]): fully_preserved - Lin Yan's appearance is retained from its reference image.",
    );
    expect(built.prompt).toContain("[reference generation]");
    expect(built.prompt).toContain("[Shot 1]");
    expect(built.prompt).toContain("The camera pushes in.");
    // 官方台词语法：稳定的说话人 ID + <d>[Language] 原文</d>。
    expect(built.prompt).toContain("Lin Yan (S1) says, <d>[English] You came.</d>");
    expect(built.prompt).toContain(
      "overall_soundscape:\nrain, distant thunder continue throughout the shot.",
    );
    expect(built.prompt).toContain("non_diegetic_music:\nN/A");

    // H3 没有负面提示词这个概念。
    expect(built.prompt).not.toContain("NEGATIVE");
    expect(built.negativePrompt).toBeUndefined();
    expect(built.prompt.length).toBeLessThanOrEqual(7000);
  });

  it("minimax_h3_basic sends one positive subject, action, and gentle camera move", () => {
    const built = buildVideoPrompt("minimax_h3_basic", {
      ...base,
      firstFramePath: "/img/studio-first.png",
      styleFragment: "no people or text",
      desc: {
        ...desc,
        cameraIntensity: "low",
        dialogue: [
          {
            characterAssetId: null,
            speaker: "visitor",
            line: "Look toward the visitor outside the frame.",
            kind: "narration",
          },
        ],
      },
    });

    expect(built.images).toEqual(["/img/studio-first.png"]);
    expect(built.prompt).toBe(
      "Lin Yan turns slowly toward the door in city rooftop at night, heavy rain. The camera pushes in with small amplitude at slow speed.",
    );
    expect(built.prompt).not.toMatch(/\bno (?:people|text)\b|不要|visitor|off-screen|voiceover/i);
    expect(built.negativePrompt).toBeUndefined();
  });

  describe("minimax_h3_basic 只发英文可见内容（2026-10-07：H3 会把中文朗读并画成字幕）", () => {
    // 取自真实项目的分镜行：衔接标记、箭头动作链、说话人台词与场景名都是中文。
    const realOpening: VideoDesc = {
      ...desc,
      visual: "镜头静定，林晚低头凝视手机",
      scene: "出租车后座",
      shotSize: "close_up",
      cameraMovement: "static",
      characterAction: "(开篇)林晚靠窗低头凝视手机→拇指悬在键盘上方不落下→眼神发空",
      dialogue: [],
    };
    const realDialogue: VideoDesc = {
      ...realOpening,
      scene: "白屿二楼画室",
      characterAction:
        "(承接上镜:苏澄举手机)苏澄: 继续补充岚序内部有人开始慌;林晚: 追问程叙;苏澄: 答下午还有岚序的会",
    };
    const staticCamera = "The camera holds a static shot with zero amplitude at zero speed.";

    it("中文分镜行：输出不含任何 CJK、内部 id 与台词，退回通用英文可见句", () => {
      for (const row of [realOpening, realDialogue]) {
        const built = buildVideoPrompt("minimax_h3_basic", {
          ...base,
          assetNames: ["白屿二楼画室", "林晚"],
          desc: row,
          firstFramePath: "/img/first.png",
        });
        expect(built.prompt).toBe(
          `the visible subject holds a natural pose in the scene. ${staticCamera}`,
        );
        expect(built.images).toEqual(["/img/first.png"]);
      }
    });

    it("调用方给出英文可见描述时直接使用，并拼镜头句", () => {
      const built = buildVideoPrompt("minimax_h3_basic", {
        ...base,
        desc: realOpening,
        visibleDescription:
          "The woman in the back seat of the taxi feels her phone buzz, looks up, and leans slightly forward.",
        firstFramePath: "/img/first.png",
      });
      expect(built.prompt).toBe(
        `The woman in the back seat of the taxi feels her phone buzz, looks up, and leans slightly forward. ${staticCamera}`,
      );
    });

    it("英文可见描述一旦含中文、引号、内部 id 或对白动词就整体作废并退回通用句", () => {
      const unsafe = [
        "林晚 looks up",
        'The woman says "you came" and looks up',
        "The woman looks up. Picture 1: mat_53d2e24c6fa19d53974a579433f513fa5ebbf9ee",
        "The woman speaks to the driver",
        "The woman looks up (承接上镜)",
      ];
      for (const visibleDescription of unsafe) {
        const built = buildVideoPrompt("minimax_h3_basic", {
          ...base,
          assetNames: ["白屿二楼画室"],
          desc: realOpening,
          visibleDescription,
          firstFramePath: "/img/first.png",
        });
        expect(built.prompt).toBe(
          `the visible subject holds a natural pose in the scene. ${staticCamera}`,
        );
      }
    });

    it("没有首帧时不拿人物参考图顶替首帧", () => {
      const built = buildVideoPrompt("minimax_h3_basic", {
        ...base,
        desc: { ...desc, shotSize: "medium" },
        referenceImagePaths: ["/img/character-sheet.png"],
      });
      expect(built.images).toEqual([]);
    });

    it("英文动作链最多保留前两个拍点，用 then 连接", () => {
      const built = buildVideoPrompt("minimax_h3_basic", {
        ...base,
        assetNames: ["The woman"],
        desc: {
          ...desc,
          scene: "a taxi",
          cameraMovement: "static",
          characterAction: "looks at the phone -> looks up -> leans forward",
        },
      });
      expect(built.prompt).toBe(
        `The woman looks at the phone, then looks up in a taxi. ${staticCamera}`,
      );
    });
  });

  it("minimax_h3_basic routes wide frames through a first-frame slow push-in", () => {
    const wide = {
      ...base,
      desc: { ...desc, shotSize: "wide" as const, cameraMovement: "tracking" as const },
    };
    expect(() => buildVideoPrompt("minimax_h3_basic", wide)).toThrow(
      "minimax_h3_basic_wide_shot_requires_first_frame",
    );
    const built = buildVideoPrompt("minimax_h3_basic", {
      ...wide,
      firstFramePath: "/img/wide-first.png",
    });
    expect(built.images).toEqual(["/img/wide-first.png"]);
    expect(built.prompt).toContain("pushes in with small amplitude at slow speed");
    expect(built.prompt).not.toContain("tracks the subject");
    expect(built.negativePrompt).toBeUndefined();
  });

  it("minimax_h3_basic gives every supported camera move an explicit amplitude and speed", () => {
    const movements = [
      "static",
      "push_in",
      "pull_out",
      "tilt_up",
      "tilt_down",
      "tracking",
    ] as const;
    for (const cameraMovement of movements) {
      const built = buildVideoPrompt("minimax_h3_basic", {
        ...base,
        desc: { ...desc, cameraMovement, cameraIntensity: "high" },
      });
      expect(built.prompt).toMatch(/amplitude.*speed/);
      expect(built.negativePrompt).toBeUndefined();
    }
  });

  it("minimax_h3_reference renders Chinese dialogue verbatim with a matching language tag", () => {
    const built = buildVideoPrompt("minimax_h3_reference", {
      ...base,
      referenceImagePaths: ["/img/linyan.png"],
      desc: {
        ...desc,
        dialogue: [
          {
            characterAssetId: "ast_linyan",
            speaker: "Lin Yan",
            line: "你来了。",
            kind: "dialogue",
          },
        ],
      },
    });
    expect(built.prompt).toContain("Lin Yan (S1) says, <d>[Chinese] 你来了。</d>");
  });

  it("minimax_h3_reference marks off-screen narration/inner-voice lines per the official voiceover syntax", () => {
    const built = buildVideoPrompt("minimax_h3_reference", {
      ...base,
      referenceImagePaths: ["/img/linyan.png"],
      desc: {
        ...desc,
        dialogue: [
          {
            characterAssetId: "ast_linyan",
            speaker: "Lin Yan",
            line: "I should not have come here.",
            kind: "inner_voice",
          },
        ],
      },
    });
    expect(built.prompt).toContain(
      "Lin Yan (S1) says in an off-screen voiceover: <d>[English] I should not have come here.</d> while Lin Yan's lips remain completely closed.",
    );
  });

  it("minimax_h3_reference drops the lowest-priority reference subjects (never a whole section) when oversized", () => {
    const longName = "reference detail ".repeat(70).trim();
    const built = buildVideoPrompt("minimax_h3_reference", {
      ...base,
      assetNames: Array.from({ length: 9 }, () => longName),
      referenceImagePaths: Array.from({ length: 9 }, (_, index) => `/img/ref-${index}.png`),
      desc: {
        ...desc,
        soundEffects: Array.from({ length: 80 }, () => ({
          text: "very loud environmental sound detail",
          category: "other" as const,
        })),
      },
    });

    expect(built.prompt.length).toBeLessThanOrEqual(7000);
    expect(built.images.length).toBeLessThan(9);
    // 六个段落都还在：降级只裁参考主体，绝不删掉官方要求的段落。
    for (const section of [
      "subject_definitions:",
      "summary:",
      "retention_analysis:",
      "detailed_description:",
      "overall_soundscape:",
      "non_diegetic_music:",
    ]) {
      expect(built.prompt).toContain(section);
    }
  });

  it("baseline: preserves every existing dialect output byte-for-byte before the renderer refactor", () => {
    // 这些期望串是 renderer 重构前实测的输出基线（逐字节冻结），改动 renderer 时
    // 必须先把这里的差异解释清楚，再确认新串是有意的。
    const outputs = [
      buildVideoPrompt("multi_reference", {
        ...base,
        referenceImagePaths: ["/img/linyan.png", "/img/rooftop.png"],
      }),
      buildVideoPrompt("first_frame", { ...base, firstFramePath: "/img/kf1.png" }),
      buildVideoPrompt("first_last_frame", {
        ...base,
        firstFramePath: "/img/kf1.png",
        lastFramePath: "/img/kf2.png",
      }),
      buildVideoPrompt("seedance_2", {
        ...base,
        referenceImagePaths: ["/img/linyan.png"],
      }),
      buildVideoPrompt("wan_2_6_single_image", { ...base, firstFramePath: "/img/kf1.png" }),
    ];

    expect(outputs).toEqual([
      {
        format: "multi_reference",
        prompt:
          "[Image 1] is Lin Yan. [Image 2] is City rooftop. stylized 3D cinematic render Scene: city rooftop at night, heavy rain Lin Yan stands at the rooftop edge under rain Featuring: Lin Yan, City rooftop close-up camera pushes in Action: turns slowly toward the door Emotion: cold fury Lighting: neon backlight through rain Dialogue action: Lin Yan speaks SFX: rain, distant thunder no subtitles, no captions, no watermark, no title overlay, no UI text",
        images: ["/img/linyan.png", "/img/rooftop.png"],
        durationSec: 5,
      },
      {
        format: "first_frame",
        prompt:
          "stylized 3D cinematic render close-up camera pushes in Action: turns slowly toward the door Emotion: cold fury Dialogue action: Lin Yan speaks SFX: rain, distant thunder no subtitles, no captions, no watermark, no title overlay, no UI text",
        images: ["/img/kf1.png"],
        durationSec: 5,
      },
      {
        format: "first_last_frame",
        prompt:
          "Transition from the first frame to the last frame. stylized 3D cinematic render close-up camera pushes in Action: turns slowly toward the door Emotion: cold fury Dialogue action: Lin Yan speaks SFX: rain, distant thunder no subtitles, no captions, no watermark, no title overlay, no UI text No new elements may appear mid-shot.",
        images: ["/img/kf1.png", "/img/kf2.png"],
        durationSec: 5,
      },
      {
        format: "seedance_2",
        prompt:
          "stylized 3D cinematic render -- subjects: Lin Yan, City rooftop -- scene: city rooftop at night, heavy rain -- Lin Yan stands at the rooftop edge under rain -- close-up -- camera pushes in -- action: turns slowly toward the door -- mood: cold fury -- lighting: neon backlight through rain -- dialogue action: Lin Yan speaks -- sfx: rain, distant thunder -- no subtitles, no captions, no watermark, no title overlay, no UI text",
        images: ["/img/linyan.png"],
        durationSec: 5,
      },
      {
        format: "wan_2_6_single_image",
        prompt:
          "camera pushes in, turns slowly toward the door, cold fury mood, dialogue action: Lin Yan speaks, no subtitles, no captions, no watermark, no title overlay, no UI text",
        images: ["/img/kf1.png"],
        durationSec: 5,
      },
    ]);
  });

  it("multi_reference names each reference's role and keeps all desc fields", () => {
    const built = buildVideoPrompt("multi_reference", {
      ...base,
      referenceImagePaths: ["/img/linyan.png", "/img/rooftop.png"],
    });
    expect(built.images).toHaveLength(2);
    expect(built.prompt).toContain("[Image 1] is Lin Yan.");
    expect(built.prompt).toContain("close-up");
    expect(built.prompt).toContain("camera pushes in");
    expect(built.prompt).toContain("Dialogue action: Lin Yan speaks");
    expect(built.prompt).toContain("no subtitles");
    expect(built.prompt).not.toContain("You came");
    expect(built.prompt).not.toContain('"');
    expect(built.prompt).toContain("SFX: rain, distant thunder");
  });

  it("first_frame omits appearance (the keyframe carries it) and requires the frame", () => {
    const built = buildVideoPrompt("first_frame", { ...base, firstFramePath: "/img/kf1.png" });
    expect(built.images).toEqual(["/img/kf1.png"]);
    expect(built.prompt).not.toContain("rooftop"); // 外观由关键帧承载，不进提示词
    expect(built.prompt).toContain("camera pushes in");
    expect(() => buildVideoPrompt("first_frame", base)).toThrow();
  });

  it("first_last_frame requires both frames and forbids new elements", () => {
    const built = buildVideoPrompt("first_last_frame", {
      ...base,
      firstFramePath: "/img/kf1.png",
      lastFramePath: "/img/kf2.png",
    });
    expect(built.images).toEqual(["/img/kf1.png", "/img/kf2.png"]);
    expect(built.prompt).toContain("No new elements");
  });

  it("seedance_2 produces segmented structure", () => {
    const built = buildVideoPrompt("seedance_2", {
      ...base,
      referenceImagePaths: ["/img/linyan.png"],
    });
    expect(built.prompt).toContain(" -- ");
    expect(built.prompt).toContain("subjects: Lin Yan, City rooftop");
    expect(built.prompt).toContain("dialogue action: Lin Yan speaks");
    expect(built.prompt).not.toContain("You came");
    expect(built.prompt).toContain("sfx: rain, distant thunder");
  });

  it("wan_2_6_single_image yields a concise motion-only prompt", () => {
    const built = buildVideoPrompt("wan_2_6_single_image", {
      ...base,
      firstFramePath: "/img/kf1.png",
    });
    expect(built.images).toEqual(["/img/kf1.png"]);
    expect(built.prompt).toContain("camera pushes in");
    expect(built.prompt).not.toContain("neon"); // 不含外观描述
  });

  it("never invents content — empty desc fields stay absent", () => {
    const minimal: VideoDesc = {
      ...desc,
      dialogue: [],
      soundEffects: [],
      emotion: "",
      lighting: "",
    };
    const built = buildVideoPrompt("multi_reference", {
      desc: minimal,
      assetNames: ["Lin Yan"],
      durationSec: 5,
      referenceImagePaths: ["/img/a.png"],
    });
    expect(built.prompt).not.toContain("Emotion:");
    expect(built.prompt).not.toContain("SFX:");
    expect(built.prompt).not.toContain('"');
  });
});

// D-218（Q4a / Q4b）：分镜内部的衔接标记、`→` 链与说话人台词行不得进入任何格式的模型提示词；
// 期望值来自设计稿（D-204 / D-205 / §7A），不是实现输出。对白走 `desc.dialogue` 通道，保持原行为。
describe("D-218 下游清洗推广：所有视频格式", () => {
  const dirtyAction =
    "(承接上镜:苏澄举手机)turns toward the door→raises the phone→苏澄: 继续补充岚序内部有人开始慌";
  const dirty: VideoDesc = {
    ...desc,
    visual: "(开篇)Lin Yan stands at the rooftop edge under rain",
    characterAction: dirtyAction,
  };
  const dirtyBase = {
    ...base,
    desc: dirty,
    firstFramePath: "/img/kf1.png",
    lastFramePath: "/img/kf2.png",
    referenceImagePaths: ["/img/linyan.png", "/img/rooftop.png"],
    supportsAudio: true,
  };
  const forbidden = /开篇|承接|→|苏澄|继续补充|Reference bindings/;

  for (const format of VideoPromptFormat.options.filter((f) => f !== "minimax_h3_basic")) {
    it(`B-218-render-all-formats: ${format} 不含衔接标记、箭头与说话人台词行`, () => {
      const built = buildVideoPrompt(format, dirtyBase);
      expect(built.prompt).not.toMatch(forbidden);
    });
  }

  it("B-218-render-all-formats: minimax_h3_basic 同样不含标记（既有行为保持）", () => {
    const built = buildVideoPrompt("minimax_h3_basic", { ...dirtyBase, assetNames: ["Lin Yan"] });
    expect(built.prompt).not.toMatch(forbidden);
  });

  it("B-218-arrow-en: 英文 → 链在 first_frame / multi_reference / seedance_2 / wan / ltx 里读作 then 链", () => {
    const expected = "turns toward the door, then raises the phone";
    expect(buildVideoPrompt("multi_reference", dirtyBase).prompt).toContain(`Action: ${expected}`);
    expect(buildVideoPrompt("first_frame", dirtyBase).prompt).toContain(`Action: ${expected}`);
    expect(buildVideoPrompt("seedance_2", dirtyBase).prompt).toContain(`action: ${expected}`);
    expect(buildVideoPrompt("wan_2_6_single_image", dirtyBase).prompt).toContain(expected);
    expect(buildVideoPrompt("minimax_h3_reference", dirtyBase).prompt).toContain(
      `${expected}, conveying`,
    );
    expect(buildVideoPrompt("ltx_paragraph", dirtyBase).prompt).toContain(
      "immediately turns toward the door, then raises",
    );
  });

  it("B-218-arrow-cn: 中文动作链的 → 保留为「，然后」（Q4a），Seedance 不丢信息", () => {
    const built = buildVideoPrompt("seedance_2", {
      ...dirtyBase,
      desc: { ...dirty, characterAction: "(开篇)林晚低头凝视手机→拇指悬在键盘上方" },
    });
    expect(built.prompt).toContain("action: 林晚低头凝视手机，然后拇指悬在键盘上方");
    expect(built.prompt).not.toMatch(/开篇|→/);
  });

  it("B-218-dialogue-kept: 有意的对白通道不被清洗破坏（LTX 引号台词、H3 <d> 语法）", () => {
    expect(buildVideoPrompt("ltx_paragraph", dirtyBase).prompt).toContain('"You came."');
    expect(buildVideoPrompt("minimax_h3_reference", dirtyBase).prompt).toContain(
      "Lin Yan (S1) says, <d>[English] You came.</d>",
    );
    expect(buildVideoPrompt("multi_reference", dirtyBase).prompt).toContain(
      "Dialogue action: Lin Yan speaks",
    );
  });

  it("B-218-plain-action: 无标记的纯动作输出不变（与 baseline 一致）", () => {
    const built = buildVideoPrompt("first_frame", { ...base, firstFramePath: "/img/kf1.png" });
    expect(built.prompt).toContain("Action: turns slowly toward the door Emotion");
  });

  it("B-218-action-all-stripped: 动作整句都是标记 / 台词时不留空的 Action 标签", () => {
    const built = buildVideoPrompt("first_frame", {
      ...base,
      firstFramePath: "/img/kf1.png",
      desc: { ...desc, characterAction: "(开篇)苏澄: 你好" },
    });
    expect(built.prompt).not.toContain("Action:");
    expect(built.prompt).not.toMatch(/开篇|苏澄/);
  });
});

describe("matchVoice", () => {
  const voices = [
    {
      title: "Warm female",
      voiceId: "f1",
      gender: "female",
      ageHint: "young adult",
      styleHint: "warm gentle",
    },
    {
      title: "Deep male",
      voiceId: "m1",
      gender: "male",
      ageHint: "adult",
      styleHint: "authoritative cold",
    },
    {
      title: "Narrator",
      voiceId: "n1",
      gender: "neutral",
      ageHint: "adult",
      styleHint: "calm narration",
    },
  ];

  it("never binds a wrong-gender voice", () => {
    const match = matchVoice(
      {
        name: "Lin Yan",
        gender: "male",
        age: "adult",
        personality: "cold",
        identity: "CEO",
        description: "",
      },
      voices,
    );
    expect(match?.voiceId).toBe("m1");
  });

  it("uses personality keywords as tiebreakers", () => {
    const match = matchVoice(
      {
        name: "A",
        gender: "",
        age: "adult",
        personality: "calm narration style",
        identity: "",
        description: "",
      },
      voices,
    );
    expect(match?.voiceId).toBe("n1");
  });
});

describe("ProviderRegistry", () => {
  it("validates builtin defs and reports missing required inputs", () => {
    const registry = new ProviderRegistry();
    for (const def of BUILTIN_PROVIDERS) registry.registerDef(def);
    expect(registry.allDefs().length).toBe(BUILTIN_PROVIDERS.length);

    registry.setConfig({
      id: "cfg1",
      providerId: "deepseek",
      enabled: true,
      concurrency: null,
      rateLimitPerMin: null,
      inputValues: {},
      enabledModels: [],
      lastTestAt: null,
      lastTestOk: null,
    });
    expect(registry.validateConfig("deepseek")).toEqual({ ok: false, missing: ["apiKey"] });

    registry.setConfig({
      id: "cfg1",
      providerId: "deepseek",
      enabled: true,
      concurrency: null,
      rateLimitPerMin: null,
      inputValues: { apiKey: "sk-x" },
      enabledModels: [],
      lastTestAt: null,
      lastTestOk: null,
    });
    expect(registry.validateConfig("deepseek").ok).toBe(true);
    expect(registry.enabledModels("text").map((m) => m.model.modelName)).toEqual(
      expect.arrayContaining(["deepseek-v4-flash", "deepseek-v4-pro"]),
    );
  });

  it("rejects defs that fail the closed schema", () => {
    const registry = new ProviderRegistry();
    expect(() => registry.registerDef({ id: "evil", transport: "exec_code" })).toThrow();
  });
});
