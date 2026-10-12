/**
 * 项目内音色唯一性与人工锁定（D-303 / B-303-unique）。
 * 期望来自设计稿：同项目两个说话角色不得绑定同一 voiceId；音色用尽时返回明确的
 * 「无可用唯一音色」结果而不是静默复用；性别未知不自动绑定；人工锁定优先占位。
 * fixture：4 个女性角色对 3 个女声（含 1 个 neutral）+ 1 个男声，纯字面量。
 */
import { describe, expect, it } from "vitest";
import { type VoiceMatchProfile, assignProjectVoices, matchUniqueVoice } from "../voiceMatch.js";

const voices = [
  { title: "Vivian", voiceId: "vivian", gender: "female", ageHint: "young", styleHint: "bright" },
  { title: "Serena", voiceId: "serena", gender: "female", ageHint: "adult", styleHint: "calm" },
  { title: "Dylan", voiceId: "dylan", gender: "male", ageHint: "adult", styleHint: "steady" },
];

const profile = (name: string, gender: string): VoiceMatchProfile => ({
  name,
  gender,
  age: "",
  personality: "",
  identity: "",
  description: "",
});

describe("matchUniqueVoice", () => {
  it("已占用音色不参与候选", () => {
    const result = matchUniqueVoice(profile("A", "female"), voices, ["vivian"]);
    expect(result).toEqual({ kind: "matched", voice: voices[1] });
  });

  it("同性别音色全部被占用：返回 no_unique_voice，不静默复用", () => {
    const result = matchUniqueVoice(profile("A", "female"), voices, ["vivian", "serena"]);
    expect(result).toEqual({ kind: "no_unique_voice" });
  });

  it("性别未知：不自动绑定", () => {
    expect(matchUniqueVoice(profile("A", ""), voices, [])).toEqual({ kind: "gender_unknown" });
  });
});

describe("assignProjectVoices", () => {
  it("B-303-unique：3 个女性角色 2 个女声，前两位各得不同音色，第三位 no_unique_voice", () => {
    const result = assignProjectVoices(
      [
        { key: "a", profile: profile("A", "female") },
        { key: "b", profile: profile("B", "female") },
        { key: "c", profile: profile("C", "female") },
        { key: "d", profile: profile("D", "male") },
      ],
      voices,
    );
    expect(result.a).toEqual({ kind: "matched", voiceId: "vivian" });
    expect(result.b).toEqual({ kind: "matched", voiceId: "serena" });
    expect(result.c).toEqual({ kind: "no_unique_voice" });
    expect(result.d).toEqual({ kind: "matched", voiceId: "dylan" });
  });

  it("人工锁定优先占位：锁定的音色不会被排在前面的角色抢走", () => {
    const result = assignProjectVoices(
      [
        { key: "a", profile: profile("A", "female") },
        { key: "b", profile: profile("B", "female"), lockedVoiceId: "vivian" },
      ],
      voices,
    );
    expect(result.b).toEqual({ kind: "locked", voiceId: "vivian" });
    expect(result.a).toEqual({ kind: "matched", voiceId: "serena" });
  });

  it("两个角色锁定同一音色：后者 locked_conflict，先者保留", () => {
    const result = assignProjectVoices(
      [
        { key: "a", profile: profile("A", "female"), lockedVoiceId: "vivian" },
        { key: "b", profile: profile("B", "female"), lockedVoiceId: "vivian" },
      ],
      voices,
    );
    expect(result.a).toEqual({ kind: "locked", voiceId: "vivian" });
    expect(result.b).toEqual({ kind: "locked_conflict", voiceId: "vivian" });
  });

  it("性别未知的角色报 gender_unknown 且不占用音色", () => {
    const result = assignProjectVoices(
      [
        { key: "a", profile: profile("A", "") },
        { key: "b", profile: profile("B", "female") },
      ],
      voices,
    );
    expect(result.a).toEqual({ kind: "gender_unknown" });
    expect(result.b).toEqual({ kind: "matched", voiceId: "vivian" });
  });
});
