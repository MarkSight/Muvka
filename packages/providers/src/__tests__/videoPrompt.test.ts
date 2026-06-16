import type { VideoDesc } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { ProviderRegistry } from "../registry.js";
import { buildVideoPrompt } from "../videoPrompt.js";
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
  soundEffects: ["rain", "distant thunder"],
};

const base = {
  desc,
  assetNames: ["Lin Yan", "City rooftop"],
  durationSec: 5,
  styleFragment: "stylized 3D cinematic render",
};

describe("buildVideoPrompt", () => {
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
    expect(built.prompt).not.toContain("rooftop"); // appearance lives in the frame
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
    expect(built.prompt).not.toContain("neon"); // no appearance text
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
