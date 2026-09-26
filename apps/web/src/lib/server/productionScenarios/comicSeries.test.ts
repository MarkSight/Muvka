/**
 * `comicSeries` 场景模块的校验用例：集序断档、集间身份锚点丢失、跨集状态不一致。
 *
 * 夹具 `seriesPlan` 是一份 6 集漫剧计划，默认给两集三镜头两组（`grp_ep1`、`grp_ep2`），
 * 两组都带身份与音色锚点；每个用例只覆盖要触发校验错误的那部分字段（例如把第 2 集的锚点清空），
 * 其余沿用默认值。
 * `emptySources` 表示素材目录为空，校验因此只看计划自身的一致性，不看素材可得性。
 */

import type { CreativePlan, SourceCatalog } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { comicSeriesModule } from "./comicSeries";

function seriesPlan(overrides?: Record<string, unknown>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_series_1",
    planId: "plan_series_1",
    revision: 1,
    scenario: "comic_drama",
    brief: {
      idea: "双胞胎姐妹互换身份的都市漫剧系列",
      source: { kind: "idea" },
      goal: "第一季全6集成片，季播模式",
      contentLocale: "zh-CN",
      constraints: [{ id: "c_1", text: "主角服装每集保持一致" }],
    },
    facts: [
      {
        id: "fact_1",
        value: "双胞胎姐妹自幼分离",
        source: "改编设定",
        status: "creative_setting",
      },
    ],
    anchors: [
      {
        id: "anc_face_mei",
        kind: "identity",
        assetId: "asset_char_mei",
        revision: 4,
        contentHash: "sha256_mei_face",
        immutableParts: ["face"],
        mutableParts: ["outfit"],
      },
      {
        id: "anc_voice_mei",
        kind: "voice",
        assetId: "asset_voice_mei",
        revision: 2,
        contentHash: "sha256_mei_voice",
        immutableParts: [],
        mutableParts: [],
      },
    ],
    story: {
      scenes: [
        {
          id: "scene_1",
          title: "车站重逢",
          summary: "姐妹十年后在车站相遇，互相试探。",
          characterIds: ["asset_char_mei"],
          lines: [{ id: "line_1", speakerCharacterId: "asset_char_mei", text: "好久不见。" }],
          location: "火车站站台",
        },
        {
          id: "scene_2",
          title: "家中对峙",
          summary: "姐妹回家后摊牌。",
          characterIds: ["asset_char_mei"],
          lines: [{ id: "line_2", speakerCharacterId: "asset_char_mei", text: "你到底是谁？" }],
          location: "客厅",
        },
      ],
    },
    shots: [
      {
        id: "shot_ep1_1",
        sceneId: "scene_1",
        goal: "建立重逢的紧张感",
        action: "妹妹抬头认出姐姐",
        lineIds: ["line_1"],
        beforeState: "妹妹低头看手机",
        afterState: "妹妹抬头直视姐姐",
        timing: { startMs: 0, durationMs: 4000 },
        cameraIntent: "缓推近景",
      },
      {
        id: "shot_ep1_2",
        sceneId: "scene_2",
        goal: "揭示矛盾",
        action: "姐姐质问妹妹",
        lineIds: ["line_2"],
        beforeState: "妹妹紧张地搓手",
        afterState: "妹妹眼眶发红",
        timing: { startMs: 4000, durationMs: 5000 },
        cameraIntent: "正反打",
      },
      {
        id: "shot_ep2_1",
        sceneId: "scene_2",
        goal: "延续冲突",
        action: "妹妹反击",
        lineIds: ["line_2"],
        beforeState: "妹妹眼眶发红",
        afterState: "妹妹擦干眼泪",
        timing: { startMs: 0, durationMs: 4000 },
        cameraIntent: "近景",
      },
    ],
    groups: [
      {
        id: "grp_ep1",
        shotIds: ["shot_ep1_1", "shot_ep1_2"],
        mode: "reference",
        targetDurationMs: 9000,
        anchorIds: ["anc_face_mei", "anc_voice_mei"],
      },
      {
        id: "grp_ep2",
        shotIds: ["shot_ep2_1"],
        mode: "reference",
        targetDurationMs: 4000,
        anchorIds: ["anc_face_mei", "anc_voice_mei"],
      },
    ],
    deliverables: [
      {
        id: "dlv_ep1",
        kind: "episode",
        episode: 1,
        order: 0,
        requiredShotIds: ["shot_ep1_1", "shot_ep1_2"],
        requiredLayers: ["subtitle"],
        audio: { dialogue: true, subtitles: true },
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
      {
        id: "dlv_ep2",
        kind: "episode",
        episode: 2,
        order: 1,
        requiredShotIds: ["shot_ep2_1"],
        requiredLayers: ["subtitle"],
        audio: { dialogue: true, subtitles: true },
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
    ],
    ...overrides,
  } as unknown as CreativePlan;
}

const emptySources: SourceCatalog = {
  trustedAssetIds: {},
  novelIds: [],
  verifiedFactIds: [],
  unknownFactIds: [],
};

describe("comicSeries module (J-03)", () => {
  it("accepts a valid multi-episode series plan", () => {
    const plan = seriesPlan();
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(true);
      expect(validation.value.errors).toHaveLength(0);
    }
  });

  it("rejects non-comic_drama scenarios", () => {
    const plan = seriesPlan({ scenario: "game_promo" });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors[0]?.code).toBe("invalid_input");
    }
  });

  it("detects episode sequence gaps", () => {
    const plan = seriesPlan({
      deliverables: [
        {
          id: "dlv_ep1",
          kind: "episode",
          episode: 1,
          order: 0,
          requiredShotIds: ["shot_ep1_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
        {
          id: "dlv_ep3",
          kind: "episode",
          episode: 3,
          order: 1,
          requiredShotIds: ["shot_ep2_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("episode sequence gap"))).toBe(
        true,
      );
    }
  });

  it("detects identity anchors dropped between consecutive episodes", () => {
    const plan = seriesPlan({
      groups: [
        {
          id: "grp_ep1",
          shotIds: ["shot_ep1_1", "shot_ep1_2"],
          mode: "reference",
          targetDurationMs: 9000,
          anchorIds: ["anc_face_mei", "anc_voice_mei"],
        },
        {
          id: "grp_ep2_no_identity",
          shotIds: ["shot_ep2_1"],
          mode: "text",
          targetDurationMs: 4000,
          anchorIds: [], // 故意丢掉身份锚点：第 2 集没有 identity，应被判为不合法
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("identity anchors"))).toBe(
        true,
      );
    }
  });

  it("detects state mismatch across episode boundaries", () => {
    const plan = seriesPlan({
      shots: [
        {
          id: "shot_ep1_1",
          sceneId: "scene_1",
          goal: "建立重逢",
          action: "妹妹抬头",
          lineIds: ["line_1"],
          beforeState: "妹妹低头看手机",
          afterState: "妹妹穿着红色外套",
          timing: { startMs: 0, durationMs: 4000 },
        },
        {
          id: "shot_ep2_1",
          sceneId: "scene_2",
          goal: "延续冲突",
          action: "妹妹反击",
          lineIds: ["line_2"],
          beforeState: "妹妹穿着蓝色外套", // 与上集 afterState 的红色外套对不上，制造跨集状态冲突
          afterState: "妹妹擦干眼泪",
          timing: { startMs: 0, durationMs: 4000 },
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("state mismatch"))).toBe(true);
    }
  });

  it("rejects truncation of a full season to a single episode", () => {
    const plan = seriesPlan({
      brief: {
        idea: "双胞胎姐妹互换身份",
        source: { kind: "idea" },
        goal: "第一季全6集成片",
        contentLocale: "zh-CN",
      },
      deliverables: [
        {
          id: "dlv_ep1_only",
          kind: "episode",
          episode: 1,
          order: 0,
          requiredShotIds: ["shot_ep1_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors[0]?.message).toContain("truncated");
    }
  });

  it("allows single episode when goal does not indicate a season", () => {
    const plan = seriesPlan({
      brief: {
        idea: "测试片段",
        source: { kind: "idea" },
        goal: "单个预告片段",
        contentLocale: "zh-CN",
      },
      deliverables: [
        {
          id: "dlv_ep1",
          kind: "episode",
          episode: 1,
          order: 0,
          requiredShotIds: ["shot_ep1_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(true);
    }
  });

  it("plans requirements with season batch expansion notes", () => {
    const plan = seriesPlan();
    const reqs = comicSeriesModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference"],
    });
    expect(reqs.ok).toBe(true);
    if (reqs.ok) {
      expect(reqs.value.capabilityNotes.some((n) => n.includes("batch mode"))).toBe(true);
      expect(reqs.value.groups[0]?.requiredAnchorIds).toContain("anc_face_mei");
    }
  });

  it("registers cross-episode quality requirements", () => {
    const plan = seriesPlan();
    const quality = comicSeriesModule.qualityRequirements(plan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const ids = quality.value.map((r) => r.requirementId);
      expect(ids).toContain("series_identity_continuity");
      expect(ids).toContain("series_verbatim_dialogue");
      expect(ids).toContain("series_continuity_states");
      expect(ids).toContain("series_dialogue_timing");
      expect(ids).toContain("series_ep1_dialogue_timing");
      expect(ids).toContain("series_ep2_dialogue_timing");
    }
  });

  it("handles plans with no episode deliverables gracefully", () => {
    const plan = seriesPlan({
      deliverables: [
        {
          id: "dlv_main",
          kind: "main",
          order: 0,
          requiredShotIds: ["shot_ep1_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(true);
    }
  });

  it("rejects episodes with empty shot assignments", () => {
    const plan = seriesPlan({
      deliverables: [
        {
          id: "dlv_ep_empty",
          kind: "episode",
          episode: 1,
          order: 0,
          requiredShotIds: [],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = comicSeriesModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("no shots assigned"))).toBe(
        true,
      );
    }
  });

  it("notes voice anchors as already approved in plan requirements", () => {
    const plan = seriesPlan();
    const reqs = comicSeriesModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference"],
    });
    expect(reqs.ok).toBe(true);
    if (reqs.ok) {
      const groupWithVoice = reqs.value.groups.find((g) =>
        g.notes.some((n) => n.includes("voice anchor")),
      );
      expect(groupWithVoice).toBeDefined();
    }
  });
});
