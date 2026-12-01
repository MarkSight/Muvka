import { storyboards, videoTracks } from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  KIT_EPISODE_ID,
  KIT_PROJECT_ID,
  addTrack,
  addTtsLines,
  makeAssemblyDb,
  selectTtsPremix,
} from "./__fixtures__/deliveryAssemblyKit";
import { setProjectSoundChoice } from "./dataObjects/projectSoundChoiceCommands";
import { type AssemblyReadinessDeps, deliveryAssemblyReadiness } from "./deliveryAssemblyReadiness";
import { applyStoryboardEdit } from "./storyboardWrite";

const input = (overrides: Record<string, unknown> = {}) => ({
  projectId: KIT_PROJECT_ID,
  scriptEpisodeId: KIT_EPISODE_ID,
  aspect: "9:16",
  locale: "zh-CN",
  draft: false,
  ...overrides,
});

type DepsOverride = Partial<{
  stale: "fresh" | "stale" | "unverifiable" | "legacy";
  gate: "pass" | "manual" | "manual_reject" | "fail" | "unavailable" | "legacy_unverifiable";
  size: { width: number; height: number } | null;
}>;

function deps(override: DepsOverride = {}): AssemblyReadinessDeps {
  const { stale = "fresh", gate = "pass", size = { width: 1080, height: 1920 } } = override;
  return {
    staleness: () => ({
      status: stale === "legacy" ? "unverifiable" : stale,
      snapshotIntegrity: stale === "legacy" ? "legacy_unverifiable" : "verified",
    }),
    gateEvidence: () => ({
      status: gate === "manual_reject" ? "manual" : gate,
      stale: false,
      runId: gate === "legacy_unverifiable" ? null : "run_1",
      manual:
        gate === "manual"
          ? { decision: "approve", reviewerId: "u", reason: "ok" }
          : gate === "manual_reject"
            ? { decision: "reject", reviewerId: "u", reason: "no" }
            : null,
    }),
    probeVideoSize: async () => size,
  };
}

describe("deliveryAssemblyReadiness（D-506、D-504）", () => {
  it("blocks an old recording after editing dialogue and accepts it again after undo", async () => {
    const db = makeAssemblyDb();
    const { storyboardId } = addTrack(db, 1, { dialogueLines: 1, audioPath: "original.wav" });
    addTtsLines(db, storyboardId, "original", [900]);
    selectTtsPremix(db, storyboardId, "original", "original.wav");
    const edit = (line: string) =>
      applyStoryboardEdit(db, KIT_PROJECT_ID, storyboardId, {
        dialogue: [{ characterAssetId: "ast", speaker: "", line, kind: "dialogue" }],
      });
    try {
      expect((await deliveryAssemblyReadiness(db, input(), deps())).ready).toBe(true);
      expect(edit("明天见")).toMatchObject({ ok: true, storyboard: { audioPath: "original.wav" } });
      const changed = await deliveryAssemblyReadiness(db, input(), deps());
      expect(changed.ready).toBe(false);
      expect(changed.tracks[0]?.draftOnly).toContain("dialogue_audio_stale");
      expect(edit("台词")).toMatchObject({ ok: true });
      expect((await deliveryAssemblyReadiness(db, input(), deps())).ready).toBe(true);
    } finally {
      db.$client.close();
    }
  });
  it("全部满足：可正式装配，给出基础事实", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    const result = await deliveryAssemblyReadiness(db, input(), deps());
    expect(result).toMatchObject({ ready: true, draftOnly: false });
    expect(result.tracks).toEqual([
      expect.objectContaining({
        trackId: "trk_1",
        sourceCandidateId: "vc_1",
        blockers: [],
        draftOnly: [],
        gateBasis: "gate_pass",
        sourceShortEdgePx: 1080,
        dialogue: "none",
      }),
    ]);
  });

  it("集内没有轨：不可装配", async () => {
    const db = makeAssemblyDb();
    const result = await deliveryAssemblyReadiness(db, input(), deps());
    expect(result).toMatchObject({
      ready: false,
      draftOnly: false,
      episodeBlockers: ["no_tracks"],
    });
  });

  it("没有选中视频 / 候选没落盘：no_selected_video", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1, { selected: false });
    const result = await deliveryAssemblyReadiness(db, input(), deps());
    expect(result.tracks[0]?.blockers).toEqual(["no_selected_video"]);
    expect(result.ready).toBe(false);
  });

  it("源陈旧 / 不可核验：硬阻断；无快照旧候选只是草稿条件", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    expect(
      (await deliveryAssemblyReadiness(db, input(), deps({ stale: "stale" }))).tracks[0]?.blockers,
    ).toEqual(["source_stale"]);
    expect(
      (await deliveryAssemblyReadiness(db, input(), deps({ stale: "unverifiable" }))).tracks[0]
        ?.blockers,
    ).toEqual(["source_unverifiable"]);
    const legacy = await deliveryAssemblyReadiness(
      db,
      input(),
      deps({ stale: "legacy", gate: "legacy_unverifiable" }),
    );
    expect(legacy.tracks[0]).toMatchObject({ blockers: [], draftOnly: ["source_gate_unchecked"] });
    expect(legacy).toMatchObject({ ready: false, draftOnly: true });
  });

  it("源门：fail / 人工否决 → source_gate_failed；unavailable → source_gate_unchecked；人工批准 → 通过并记依据", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    const blockers = async (gate: DepsOverride["gate"]) =>
      (await deliveryAssemblyReadiness(db, input(), deps({ gate }))).tracks[0];
    expect((await blockers("fail"))?.blockers).toEqual(["source_gate_failed"]);
    expect((await blockers("manual_reject"))?.blockers).toEqual(["source_gate_failed"]);
    expect((await blockers("unavailable"))?.blockers).toEqual(["source_gate_unchecked"]);
    expect(await blockers("manual")).toMatchObject({
      blockers: [],
      gateBasis: "manual_gate_decision",
    });
  });

  it("画幅：集内混画幅 aspect_mixed；请求画幅不在交付范围 aspect_not_deliverable", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    addTrack(db, 2, { aspect: "16:9" });
    const mixed = await deliveryAssemblyReadiness(db, input(), deps());
    expect(mixed.tracks.map((t) => t.blockers)).toEqual([[], ["aspect_mixed"]]);
    const bad = await deliveryAssemblyReadiness(db, input({ aspect: "1:1" }), deps());
    expect(bad.tracks[0]?.blockers).toContain("aspect_not_deliverable");
  });

  it("源几何：画幅偏差 > 2% 阻断；短边 < 720 正式阻断、草稿降级", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    const square = await deliveryAssemblyReadiness(
      db,
      input(),
      deps({ size: { width: 1000, height: 1000 } }),
    );
    expect(square.tracks[0]?.blockers).toEqual(["aspect_mismatch"]);
    const low = await deliveryAssemblyReadiness(
      db,
      input(),
      deps({ size: { width: 540, height: 960 } }),
    );
    expect(low.tracks[0]).toMatchObject({
      blockers: [],
      draftOnly: ["source_below_720p"],
      sourceShortEdgePx: 540,
    });
    expect(low).toMatchObject({ ready: false, draftOnly: true });
    // H3 768P 竖屏实际 768×1344，与 9:16 偏差 1.56%，必须落在容差内（不会被拦成 aspect_mismatch）。
    const h3 = await deliveryAssemblyReadiness(
      db,
      input(),
      deps({ size: { width: 768, height: 1344 } }),
    );
    expect(h3.tracks[0]?.blockers).toEqual([]);
    expect(h3.tracks[0]?.draftOnly).toEqual([]);
    const unprobeable = await deliveryAssemblyReadiness(db, input(), deps({ size: null }));
    expect(unprobeable.tracks[0]?.blockers).toEqual(["source_unverifiable"]);
  });

  it("对白：有台词但没有 TTS 预混 → dialogue_audio_missing（草稿条件）；时间轴超出镜头 → dialogue_exceeds_clip", async () => {
    const db = makeAssemblyDb();
    const { storyboardId } = addTrack(db, 1, { dialogueLines: 2, shotDurationSec: 3 });
    const missing = await deliveryAssemblyReadiness(db, input(), deps());
    expect(missing.tracks[0]).toMatchObject({
      dialogue: "missing",
      draftOnly: ["dialogue_audio_missing"],
    });

    db.update(storyboards)
      .set({ audioPath: "storage/audio/mix.wav" })
      .where(eq(storyboards.id, storyboardId))
      .run();
    addTtsLines(db, storyboardId, "task_a", [1000, 2500]);
    selectTtsPremix(db, storyboardId, "task_a");
    const fits = await deliveryAssemblyReadiness(db, input(), deps());
    expect(fits.tracks[0]).toMatchObject({ dialogue: "present", draftOnly: [] });
    expect(fits.ready).toBe(true);

    addTtsLines(db, storyboardId, "task_b", [1000, 3600], 20);
    selectTtsPremix(db, storyboardId, "task_b");
    const over = await deliveryAssemblyReadiness(db, input(), deps());
    expect(over.tracks[0]?.draftOnly).toEqual(["dialogue_exceeds_clip"]);
  });
});

describe("assemblySourceHash（D-507）", () => {
  async function hash(
    db: ReturnType<typeof makeAssemblyDb>,
    overrides: Record<string, unknown> = {},
  ) {
    return (await deliveryAssemblyReadiness(db, input(overrides), deps())).sourceHash;
  }

  it("同输入同哈希；重做 TTS、换配音文件、换视频候选、改素材选择、改画幅 / 语言 / 草稿都会变", async () => {
    const db = makeAssemblyDb();
    const { storyboardId, trackId } = addTrack(db, 1, { dialogueLines: 1, audioPath: "a.wav" });
    addTtsLines(db, storyboardId, "task_a", [1000]);
    selectTtsPremix(db, storyboardId, "task_a");
    const base = await hash(db);
    expect(await hash(db)).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);

    expect(await hash(db, { locale: "en" })).not.toBe(base);
    expect(await hash(db, { draft: true })).not.toBe(base);
    expect(await hash(db, { aspect: "16:9" })).not.toBe(base);

    addTtsLines(db, storyboardId, "task_b", [1000], 20);
    selectTtsPremix(db, storyboardId, "task_b");
    const afterTts = await hash(db);
    expect(afterTts).not.toBe(base);

    db.update(storyboards)
      .set({ audioPath: "b.wav" })
      .where(eq(storyboards.id, storyboardId))
      .run();
    const afterAudio = await hash(db);
    expect(afterAudio).not.toBe(afterTts);

    db.update(videoTracks)
      .set({ selectedCandidateId: "vc_other" })
      .where(eq(videoTracks.id, trackId))
      .run();
    expect(await hash(db)).not.toBe(afterAudio);
  });

  it("项目素材选择变化会改哈希", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    const base = await hash(db);
    const set = setProjectSoundChoice(
      db,
      { projectId: KIT_PROJECT_ID, actor: "user", source: "api", operationId: "op" },
      { targetKind: "episode_music", targetKey: KIT_EPISODE_ID, entryId: null },
    );
    expect(set.ok).toBe(true);
    expect(await hash(db)).not.toBe(base);
  });

  it("局部重做只影响被改的那条轨的事实（其它轨事实不变）", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    addTrack(db, 2);
    const before = await deliveryAssemblyReadiness(db, input(), deps());
    db.update(videoTracks)
      .set({ selectedCandidateId: "vc_x" })
      .where(eq(videoTracks.id, "trk_2"))
      .run();
    const after = await deliveryAssemblyReadiness(db, input(), deps());
    expect(after.sourceHash).not.toBe(before.sourceHash);
    expect(after.tracks[0]?.sourceCandidateId).toBe(before.tracks[0]?.sourceCandidateId);
  });

  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it("regression: 新配音半批未采用不改变旧装配哈希或对白时长判定（2026-10-16）", async () => {
    const db = makeAssemblyDb();
    const { storyboardId } = addTrack(db, 1, { dialogueLines: 1, audioPath: "old_mix.wav" });
    addTtsLines(db, storyboardId, "task_old", [1000]);
    selectTtsPremix(db, storyboardId, "task_old");
    const before = await deliveryAssemblyReadiness(db, input(), deps());

    addTtsLines(db, storyboardId, "task_partial", [9000], 30);
    const after = await deliveryAssemblyReadiness(db, input(), deps());

    expect(after.sourceHash).toBe(before.sourceHash);
    expect(after.tracks[0]).toMatchObject({ dialogue: "present", draftOnly: [] });
    expect(after.ready).toBe(true);
  });
});
