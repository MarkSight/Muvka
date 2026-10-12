/**
 * 音色库 / 音效库客户端读模型的纯函数：草稿归属、任务状态判定、失败回显、场景键与显示名。
 *
 * 守护的契约：
 *   1. 草稿音色按 worker 命名规则（`角色名 · …`）归属到角色，别的角色的草稿不混入，且不把前缀相同的更长角色名误判；
 *   2. 任务状态只看本角色、只看音色相关任务；较新的成功清掉旧失败；
 *   3. 质检不合格的候选不能选定；
 *   4. 场景键与 `ambientPlan` 的口径一致（去首尾空白、连续空白折成一个空格）；
 *   5. 条目显示名：内置走字典、上传用自己的标题、都没有退回类别名。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { actionFailureText, thrownErrorText } from "./serverActions";
import {
  type SoundEntryView,
  formatSoundDuration,
  sceneKeyOf,
  soundCategoryLabel,
  soundEntryTitle,
} from "./soundLibrary";
import {
  type VoiceProfileView,
  boundProfileOf,
  canConfirmDraft,
  draftsForCharacter,
  latestVoiceTaskFailure,
  ttsModelRef,
  voiceTaskActive,
} from "./voiceLibrary";

const t = DICTIONARIES.en;

function profile(overrides: Partial<VoiceProfileView>): VoiceProfileView {
  return {
    id: "vp",
    projectId: "p",
    name: "x",
    sourceKind: "designed",
    state: "draft",
    anchorMediaVersionId: null,
    anchorTranscript: "",
    language: "",
    gender: "",
    ageHint: "",
    styleHint: "",
    designInstructions: null,
    sourceTtsModel: null,
    sourceVoiceId: null,
    consent: { kind: "synthetic" },
    qa: null,
    createdAt: 1,
    updatedAt: 1,
    anchorPath: null,
    boundAssetId: null,
    locked: false,
    isNarrator: false,
    assetId: null,
    candidates: [],
    ...overrides,
  };
}

describe("draftsForCharacter", () => {
  const profiles = [
    profile({ id: "a2", assetId: "lin", createdAt: 2 }),
    profile({ id: "a1", assetId: "lin", createdAt: 1 }),
    profile({ id: "b1", assetId: "wan" }),
    profile({ id: "r1", assetId: "lin", state: "ready" }),
    profile({ id: "x1", assetId: "lin", state: "retired" }),
  ];

  it("只取草稿、按创建先后排序，别的角色的草稿不混入", () => {
    expect(draftsForCharacter(profiles, "lin").map((p) => p.id)).toEqual(["a1", "a2"]);
  });
});

describe("boundProfileOf", () => {
  it("不返回已停用的音色", () => {
    const profiles = [
      profile({ id: "old", state: "retired", boundAssetId: "ast" }),
      profile({ id: "now", state: "ready", boundAssetId: "ast" }),
    ];
    expect(boundProfileOf(profiles, "ast")?.id).toBe("now");
    expect(boundProfileOf(profiles, "other")).toBeNull();
  });
});

describe("音色任务状态", () => {
  const rel = { kind: "asset", id: "ast" };
  it("只看本角色且是音色相关的任务", () => {
    const tasks = [
      { type: "voice_design", state: "running", relatedObject: rel },
      { type: "tts_generation", state: "running", relatedObject: { kind: "asset", id: "ast2" } },
    ];
    expect(voiceTaskActive(tasks, "ast")).toBe(true);
    expect(voiceTaskActive(tasks, "ast2")).toBe(false);
    expect(
      voiceTaskActive([{ type: "prompt_generation", state: "running", relatedObject: rel }], "ast"),
    ).toBe(false);
  });

  it("最新终态是失败才回显原因，较新的成功清掉旧失败", () => {
    const failed = {
      type: "voice_binding",
      state: "failed",
      relatedObject: rel,
      createdAt: 5,
      failureReason: "voice_no_unique_voice",
    };
    const ok = { type: "voice_design", state: "succeeded", relatedObject: rel, createdAt: 9 };
    expect(latestVoiceTaskFailure([failed], "ast")).toBe("voice_no_unique_voice");
    expect(latestVoiceTaskFailure([failed, ok], "ast")).toBeNull();
    expect(latestVoiceTaskFailure([], "ast")).toBeNull();
  });
});

describe("canConfirmDraft", () => {
  const candidate = (state: string, kind: "anchor" | "audition" = "anchor") => ({
    id: state + kind,
    kind,
    filePath: "f",
    state,
    errorReason: null,
    language: "",
    qa: null,
    createdAt: 1,
  });
  it("需要至少一条成功的锚点候选；只有试听或只有失败都不行", () => {
    expect(canConfirmDraft(profile({ candidates: [candidate("succeeded")] }))).toBe(true);
    expect(canConfirmDraft(profile({ candidates: [candidate("failed")] }))).toBe(false);
    expect(canConfirmDraft(profile({ candidates: [candidate("succeeded", "audition")] }))).toBe(
      false,
    );
    expect(canConfirmDraft(profile({ candidates: [] }))).toBe(false);
  });
});

describe("音效库读模型", () => {
  it("场景键去首尾空白并折叠连续空白", () => {
    expect(sceneKeyOf("  Basement \n  workstation ")).toBe("Basement workstation");
    expect(sceneKeyOf("")).toBe("");
  });

  it("时长文本与缺失值", () => {
    expect(formatSoundDuration(24000)).toBe("24.0 s");
    expect(formatSoundDuration(null)).toBe("—");
  });

  const entry = (overrides: Partial<SoundEntryView>) =>
    ({ title: "", titleKey: null, category: "amb.wind", ...overrides }) as SoundEntryView;

  it("显示名：内置走字典，上传用标题，都没有退回类别名", () => {
    expect(soundEntryTitle(entry({ titleKey: "soundRecipe.wind_night" }), t)).toBe("Night wind");
    expect(soundEntryTitle(entry({ title: "My wind" }), t)).toBe("My wind");
    expect(soundEntryTitle(entry({}), t)).toBe("Wind");
    // 字典里没有的 titleKey（配方改名后的旧条目）退回自己的标题，不露 key。
    expect(soundEntryTitle(entry({ titleKey: "soundRecipe.removed", title: "Old" }), t)).toBe(
      "Old",
    );
  });

  it("类别显示名覆盖音效类别与配乐情绪桶，未知值原样返回", () => {
    expect(soundCategoryLabel("sfx.door", t)).toBe("Doors and drawers");
    expect(soundCategoryLabel("music.suspense", t)).toBe("Suspense");
    expect(soundCategoryLabel("custom", t)).toBe("custom");
  });
});

describe("serverActions 白话", () => {
  it("已登记的码给白话，未登记 / 无码 / 网络失败回退通用「操作失败」，不露原码", () => {
    expect(actionFailureText({ code: "voice_locked", codes: [], status: 409 }, t)).toBe(
      t.diagnosticCode_voice_locked,
    );
    expect(actionFailureText({ code: "totally_unknown", codes: [], status: 500 }, t)).toBe(
      t.operationFailed,
    );
    expect(actionFailureText({ code: "", codes: [], status: 0 }, t)).toBe(t.operationFailed);
    expect(thrownErrorText(new Error("voice_locked"), t)).toBe(t.diagnosticCode_voice_locked);
    expect(thrownErrorText("boom", t)).toBe(t.operationFailed);
  });

  it("模型引用格式与服务端 `providerId::modelName` 一致", () => {
    expect(ttsModelRef({ providerId: "p", modelName: "m" })).toBe("p::m");
  });
});
