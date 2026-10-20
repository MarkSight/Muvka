import { describe, expect, it } from "vitest";
import type { ShotAudioRosterEntry } from "./shotAudioPlan";
import {
  type PlanShot,
  type StoryboardPlanFinding,
  validateStoryboardPlan,
} from "./storyboardPlanValidator";

const roster: ShotAudioRosterEntry[] = [
  { assetId: "a_lin", name: "林晚", aliases: [] },
  { assetId: "a_su", name: "苏澄", aliases: [] },
  { assetId: "a_zhou", name: "周岚", aliases: [] },
];

function shot(id: string, order: number, patch: Partial<PlanShot> = {}): PlanShot {
  return {
    id,
    order,
    sceneKey: "s1",
    durationSec: 5.2,
    shotSize: "medium",
    cameraMovement: "static",
    visual: "林晚站在窗前",
    characterAction: "",
    dialogue: [],
    referencedAssetIds: ["a_lin"],
    ...patch,
  };
}

function line(speaker: string, assetId: string | null, text: string) {
  return { characterAssetId: assetId, speaker, line: text, kind: "dialogue" };
}

function codes(findings: StoryboardPlanFinding[]) {
  return findings.map((f) => f.code);
}

function run(shots: PlanShot[], extra: Partial<Parameters<typeof validateStoryboardPlan>[0]> = {}) {
  return validateStoryboardPlan({ shots, roster, ...extra });
}

describe("validateStoryboardPlan", () => {
  it("干净的分镜不产生任何警示", () => {
    const shots = [
      shot("a", 0, { shotSize: "wide", cameraMovement: "push_in" }),
      shot("b", 1, { shotSize: "close_up", cameraMovement: "static" }),
    ];
    expect(run(shots)).toEqual([]);
  });

  it("dialogue_overflow：台词需时超过镜长（按网格对齐后的有效镜长），附拆镜建议", () => {
    // 7 句 ×约 13 字，两人交替，镜长 5.2 s（n=107 形态）
    const dialogue = Array.from({ length: 7 }, (_, i) =>
      i % 2 === 0
        ? line("苏澄", "a_su", "这是一句比较长的台词内容")
        : line("林晚", "a_lin", "这是另一句比较长的话"),
    );
    const findings = run([shot("x", 0, { dialogue, referencedAssetIds: ["a_su", "a_lin"] })]);
    const overflow = findings.find((f) => f.code === "dialogue_overflow");
    expect(overflow?.shotIds).toEqual(["x"]);
    expect(Number(overflow?.detail.needMs)).toBeGreaterThan(5200);
    expect(overflow?.detail.splitReason).toBeDefined();
  });

  it("台词放得下时不报 dialogue_overflow；镜长不足 H3 下限时按下限计", () => {
    const ok = run([
      shot("x", 0, { durationSec: 3, dialogue: [line("林晚", "a_lin", "你来了。")] }),
    ]);
    expect(codes(ok)).not.toContain("dialogue_overflow");
  });

  it("speaker_not_referenced：画内说话人不在首帧参考里", () => {
    const findings = run([
      shot("x", 0, {
        dialogue: [line("林晚", "a_lin", "你好"), line("苏澄", "a_su", "你好")],
        referencedAssetIds: ["a_lin"],
      }),
    ]);
    const f = findings.find((i) => i.code === "speaker_not_referenced");
    expect(f?.detail.missingAssetIds).toEqual(["a_su"]);
  });

  it("speaker_not_referenced 不针对画外音 / 内心独白", () => {
    const findings = run([
      shot("x", 0, {
        dialogue: [
          { characterAssetId: "a_su", speaker: "苏澄（OS）", line: "嗯", kind: "dialogue" },
        ],
        referencedAssetIds: ["a_lin"],
      }),
    ]);
    expect(codes(findings)).not.toContain("speaker_not_referenced");
  });

  it("static_run：同场景连续 3 镜同景别且 static 报一次，列出整段", () => {
    const findings = run([
      shot("a", 0),
      shot("b", 1),
      shot("c", 2),
      shot("d", 3),
      shot("e", 4, { shotSize: "close_up" }),
    ]);
    const runs = findings.filter((f) => f.code === "static_run");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.shotIds).toEqual(["a", "b", "c", "d"]);
  });

  it("static_run：换场景或有运镜即断开；阈值可注入", () => {
    const broken = run([
      shot("a", 0),
      shot("b", 1, { cameraMovement: "push_in" }),
      shot("c", 2),
      shot("d", 3, { sceneKey: "s2" }),
    ]);
    expect(codes(broken)).not.toContain("static_run");
    const twoOnly = validateStoryboardPlan(
      { shots: [shot("a", 0), shot("b", 1)], roster },
      { staticRunMin: 2 },
    );
    expect(codes(twoOnly)).toContain("static_run");
  });

  it("no_reverse_shot：同场景连续对话段有 ≥2 个说话人却没有正反打 / 过肩", () => {
    const findings = run([
      shot("a", 0, {
        dialogue: [line("林晚", "a_lin", "你来了")],
        referencedAssetIds: ["a_lin", "a_su"],
        shotSize: "wide",
        cameraMovement: "push_in",
      }),
      shot("b", 1, {
        dialogue: [line("苏澄", "a_su", "我来了")],
        referencedAssetIds: ["a_lin", "a_su"],
        shotSize: "wide",
        cameraMovement: "pan_left",
      }),
    ]);
    const f = findings.find((i) => i.code === "no_reverse_shot");
    expect(f?.shotIds).toEqual(["a", "b"]);
  });

  it("no_reverse_shot：文本或 cameraPosition 里有过肩 / 正反打即通过；单人对话段不报", () => {
    const covered = run([
      shot("a", 0, {
        dialogue: [line("林晚", "a_lin", "你来了")],
        referencedAssetIds: ["a_lin", "a_su"],
        shotSize: "wide",
        cameraMovement: "push_in",
      }),
      shot("b", 1, {
        dialogue: [line("苏澄", "a_su", "我来了")],
        referencedAssetIds: ["a_lin", "a_su"],
        visual: "过肩镜头，苏澄回答",
        shotSize: "close_up",
        cameraMovement: "pan_left",
      }),
    ]);
    expect(codes(covered)).not.toContain("no_reverse_shot");
    const single = run([
      shot("a", 0, {
        dialogue: [line("林晚", "a_lin", "你来了")],
        shotSize: "wide",
        cameraMovement: "push_in",
      }),
    ]);
    expect(codes(single)).not.toContain("no_reverse_shot");
  });

  it("text_as_content：画面描述含屏幕显示 / 白板写字类承载信息的文字镜头", () => {
    const findings = run([
      shot("a", 0, { visual: "屏幕显示倒计时 7 天", shotSize: "wide", cameraMovement: "push_in" }),
      shot("b", 1, { characterAction: "林晚在白板上写下三个名字", shotSize: "close_up" }),
      shot("c", 2, { visual: "林晚看向窗外", shotSize: "full", cameraMovement: "tracking" }),
    ]);
    const f = findings.filter((i) => i.code === "text_as_content");
    expect(f.map((i) => i.shotIds[0])).toEqual(["a", "b"]);
  });

  it("schema_incomplete：缺 shotSize / cameraMovement（ep16 形态），缺 lighting 默认不算", () => {
    const findings = run([
      shot("a", 0, { shotSize: undefined, cameraMovement: null }),
      shot("b", 1, { shotSize: "wide", cameraMovement: "push_in", lighting: "" }),
    ]);
    const f = findings.filter((i) => i.code === "schema_incomplete");
    expect(f).toHaveLength(1);
    expect(f[0]?.shotIds).toEqual(["a"]);
    expect(f[0]?.detail.missingFields).toEqual(["shotSize", "cameraMovement"]);
  });

  it("schema_incomplete：必填字段可注入（把 lighting 加进去）", () => {
    const findings = validateStoryboardPlan(
      { shots: [shot("a", 0, { lighting: "" })], roster },
      { requiredFields: ["lighting"] },
    );
    expect(findings.find((i) => i.code === "schema_incomplete")?.detail.missingFields).toEqual([
      "lighting",
    ]);
  });

  it("script_density：分镜有效总时长超过目标时返回实际时间证据", () => {
    const shots = Array.from({ length: 6 }, (_, i) =>
      shot(`s${i}`, i, { sceneKey: `k${i}`, shotSize: i % 2 ? "wide" : "close_up" }),
    );
    const bad = run(shots, { episode: { durationSec: 30 } });
    expect(bad.find((finding) => finding.code === "script_density")).toMatchObject({
      shotIds: [],
      detail: { plannedDurationMs: 31200, durationSec: 30 },
    });
    expect(codes(run(shots, { episode: { durationSec: 32 } }))).not.toContain("script_density");
  });

  it("script_density：台词与停顿总需时超过目标，即使镜头标短也不能通过", () => {
    const findings = run([shot("a", 0, { dialogue: [line("林晚", "a_lin", "字".repeat(100))] })], {
      episode: { durationSec: 10 },
    });
    expect(
      Number(findings.find((finding) => finding.code === "script_density")?.detail.dialogueNeedMs),
    ).toBeGreaterThan(10000);
  });

  it("lighting_variant_missing：夜景分镜引用的场景没有对应时段变体", () => {
    const findings = run([
      shot("a", 0, {
        timeOfDay: "night",
        scene: { baseTimeOfDay: "day", variantTimesOfDay: [], variantWeathers: [] },
      }),
      shot("b", 1, {
        timeOfDay: "night",
        shotSize: "wide",
        scene: { baseTimeOfDay: "day", variantTimesOfDay: ["night"], variantWeathers: [] },
      }),
      shot("c", 2, {
        timeOfDay: "day",
        shotSize: "close_up",
        scene: { baseTimeOfDay: "day", variantTimesOfDay: [], variantWeathers: [] },
      }),
    ]);
    const f = findings.filter((i) => i.code === "lighting_variant_missing");
    expect(f.map((i) => i.shotIds[0])).toEqual(["a"]);
  });

  it("输入乱序时按 order 排序后检查", () => {
    const findings = run([shot("c", 2), shot("a", 0), shot("b", 1)]);
    expect(findings.find((f) => f.code === "static_run")?.shotIds).toEqual(["a", "b", "c"]);
  });
});
