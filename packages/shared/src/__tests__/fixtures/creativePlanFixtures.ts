/**
 * C1 创作计划（`creative_plan_v1`）的共享 fixture 工厂，契约测试与集成测试共用。
 *
 * 这是 fixture 模块而不是测试文件：每个工厂返回 JSON 兼容的原始 plan 候选对象（不是解析后的
 * `CreativePlan`），`overrides` 在顶层浅合并——测试改一个字段就得到一条反例。
 *
 * fixture 取值：`revision`、`sha256_***`、`assetId`、时长与分辨率都是固定字面量，只为满足
 * schema 与引用完整性检查；三份正例（comic_drama / game_promo / ad_series）分别覆盖 novel、
 * idea、mixed 三种来源，以及实拍证明与概念画面的区分。
 */

export function comicDramaPlan(overrides?: Record<string, unknown>) {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_comic_1",
    planId: "plan_comic_1",
    revision: 3,
    scenario: "comic_drama",
    brief: {
      idea: "双胞胎互换身份的都市漫剧",
      source: { kind: "novel", novelId: "novel_1", chapterIds: ["ch_1", "ch_2"] },
      goal: "第一季前两集成片",
      contentLocale: "zh-CN",
      constraints: [{ id: "c_1", text: "主角服装每集保持一致" }],
    },
    facts: [
      {
        id: "fact_1",
        value: "双胞胎姐妹自幼分离",
        source: "novel_1 第1章",
        status: "verified",
      },
      {
        id: "fact_2",
        value: "妹妹左手有月牙形胎记",
        source: "改编设定",
        status: "creative_setting",
      },
    ],
    anchors: [
      {
        id: "anc_face_1",
        kind: "identity",
        assetId: "asset_char_mei",
        revision: 4,
        contentHash: "sha256_1111111111111111",
        immutableParts: ["face"],
        mutableParts: ["outfit"],
      },
      {
        id: "anc_style_1",
        kind: "style",
        assetId: "asset_style_anime",
        revision: 2,
        contentHash: "sha256_2222222222222222",
        immutableParts: ["line_weight"],
        mutableParts: ["lighting"],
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
      ],
    },
    shots: [
      {
        id: "shot_1",
        sceneId: "scene_1",
        goal: "建立重逢的紧张感",
        action: "妹妹抬头认出姐姐",
        lineIds: ["line_1"],
        beforeState: "妹妹低头看手机",
        afterState: "妹妹抬头直视姐姐",
        timing: { startMs: 0, durationMs: 4000 },
        cameraIntent: "缓推近景",
      },
    ],
    groups: [
      {
        id: "grp_1",
        shotIds: ["shot_1"],
        mode: "reference",
        targetDurationMs: 4000,
        anchorIds: ["anc_face_1", "anc_style_1"],
      },
    ],
    deliverables: [
      {
        id: "dlv_ep1",
        kind: "episode",
        episode: 1,
        order: 0,
        requiredShotIds: ["shot_1"],
        requiredLayers: ["subtitle"],
        audio: { dialogue: true, subtitles: true },
        spec: { widthPx: 1920, heightPx: 1080, fps: { num: 24000, den: 1001 }, container: "mp4" },
        required: true,
      },
      {
        id: "dlv_cover",
        kind: "attachment",
        order: 1,
        requiredShotIds: ["shot_1"],
        spec: { widthPx: 1280, heightPx: 720, container: "mp4" },
        required: false,
      },
    ],
    ...overrides,
  };
}

export function gamePromoPlan(overrides?: Record<string, unknown>) {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_game_1",
    planId: "plan_game_1",
    revision: 1,
    scenario: "game_promo",
    brief: {
      idea: "用一段真实战斗实机展示新英雄连招",
      source: { kind: "idea" },
      goal: "一条30秒主宣传片",
      contentLocale: "zh-CN",
    },
    facts: [],
    anchors: [
      {
        id: "anc_hero",
        kind: "identity",
        assetId: "asset_hero_7",
        revision: 1,
        contentHash: "sha256_3333333333333333",
        immutableParts: ["armor_silhouette"],
        mutableParts: ["pose"],
      },
    ],
    story: {
      primaryGoal: "让观众理解新英雄的连招手感",
      sellingPoint: "三段位移无缝连招",
      scenes: [
        {
          id: "gscene_1",
          kind: "real_gameplay_proof",
          description: "直接引用实机录制：完整三段连招命中训练木桩。",
          proofAssetId: "asset_gameplay_capture_1",
        },
        {
          id: "gscene_2",
          kind: "concept",
          description: "概念演出：英雄立于山巅眺望战场。",
        },
      ],
      cta: { text: "9月30日 全平台上线" },
    },
    shots: [
      {
        id: "gshot_1",
        sceneId: "gscene_1",
        goal: "",
        action: "实机连招完整展示",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 8000 },
      },
      {
        id: "gshot_2",
        sceneId: "gscene_2",
        goal: "",
        action: "概念镜头远眺",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 3000 },
      },
    ],
    groups: [
      {
        id: "ggrp_1",
        shotIds: ["gshot_1"],
        mode: "edit",
        targetDurationMs: 8000,
        anchorIds: ["anc_hero"],
        sourceMedia: {
          durationMs: 8000,
          fps: { num: 60, den: 1 },
          startFrame: 0,
          frameCount: 480,
        },
      },
    ],
    deliverables: [
      {
        id: "gdlv_main",
        kind: "main",
        order: 0,
        requiredShotIds: ["gshot_1", "gshot_2"],
        requiredLayers: ["cta_overlay"],
        audio: { music: true, narration: true },
        spec: { widthPx: 3840, heightPx: 2160, container: "mp4" },
        required: true,
      },
    ],
    ...overrides,
  };
}

export function adSeriesPlan(overrides?: Record<string, unknown>) {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_ad_1",
    planId: "plan_ad_1",
    revision: 2,
    scenario: "ad_series",
    brief: {
      idea: "保温杯通勤场景短片，突出316不锈钢内胆",
      source: { kind: "mixed", novelId: "novel_brand_book", chapterIds: [] },
      goal: "横竖两条版本",
      contentLocale: "zh-CN",
      constraints: [{ id: "c_brand", text: "品牌名必须使用注册字体原文" }],
    },
    facts: [
      {
        id: "pfact_1",
        value: "内胆采用316不锈钢",
        source: "产品规格书 v3",
        status: "provided_unverified",
      },
      { id: "pfact_2", value: "续航测试尚无数据", source: "", status: "unknown" },
    ],
    anchors: [
      {
        id: "panc_product",
        kind: "identity",
        assetId: "asset_bottle_hero_shot",
        revision: 2,
        contentHash: "sha256_4444444444444444",
        immutableParts: ["packaging_structure", "logo"],
        mutableParts: ["background"],
      },
    ],
    story: {
      productName: "山涧保温杯",
      brandConstraints: ["品牌名必须使用注册字体原文"],
      scenes: [
        {
          id: "pscene_1",
          kind: "product_demo",
          description: "旋开杯盖展示内胆材质。",
          factIds: ["pfact_1"],
        },
        {
          id: "pscene_2",
          kind: "cta",
          description: "品牌定版与购买引导。",
        },
      ],
      cta: { text: "现在下单立减50元" },
    },
    shots: [
      {
        id: "pshot_1",
        sceneId: "pscene_1",
        goal: "",
        action: "手持旋开杯盖特写",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 2500 },
      },
    ],
    groups: [
      {
        id: "pgrp_1",
        shotIds: ["pshot_1"],
        mode: "first",
        targetDurationMs: 2500,
        anchorIds: ["panc_product"],
      },
    ],
    deliverables: [
      {
        id: "pdlv_main_h",
        kind: "main",
        order: 0,
        requiredShotIds: ["pshot_1"],
        requiredLayers: ["cta_overlay", "qr"],
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
      {
        id: "pdlv_main_v",
        kind: "variant",
        variant: "vertical",
        order: 1,
        requiredShotIds: ["pshot_1"],
        spec: { widthPx: 1080, heightPx: 1920, container: "mp4" },
        required: true,
      },
    ],
    ...overrides,
  };
}
