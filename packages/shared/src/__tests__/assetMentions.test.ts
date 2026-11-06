import { describe, expect, it } from "vitest";
import {
  assetMentionTextForEditor,
  canonicalizeAssetMentionTokens,
  canonicalizeStoryboardReferences,
  compileStoryboardImagePrompt,
  composeStoryboardImagePrompt,
  parseAssetMentions,
  renderAssetMentionParts,
  resolveAssetLabel,
  resolveStoryboardAssetRefs,
} from "../assetMentions.js";

const catalog = [
  { assetId: "ast_role", assetKind: "asset" as const, name: "林晚", type: "character" },
  { assetId: "ast_room", assetKind: "asset" as const, name: "病房", type: "scene" },
  {
    assetId: "dst_blood",
    assetKind: "derived_asset" as const,
    name: "林晚·染血",
    type: "character",
  },
];

describe("asset mention helpers", () => {
  it("parses canonical asset id mentions and deduplicates repeated refs", () => {
    expect(parseAssetMentions("@[asset:ast_role] 看向 @[asset:ast_role]", catalog)).toEqual({
      refs: [{ assetId: "ast_role", assetKind: "asset" }],
      unresolved: [],
    });
  });

  it("resolves derived asset id mentions through the catalog", () => {
    expect(parseAssetMentions("@[asset:ast_room] 内 @[asset:dst_blood]", catalog)).toEqual({
      refs: [
        { assetId: "ast_room", assetKind: "asset" },
        { assetId: "dst_blood", assetKind: "derived_asset" },
      ],
      unresolved: [],
    });
  });

  it("parse and render resolve id tokens only; a renamed asset still renders its new name", () => {
    expect(parseAssetMentions("@[asset:病房] 内 @[asset:林晚·染血]", catalog)).toEqual({
      refs: [],
      unresolved: ["病房", "林晚·染血"],
    });
    expect(renderAssetMentionParts("@[asset:病房]", catalog)).toEqual([
      { type: "text", text: "病房" },
    ]);
    expect(resolveAssetLabel("病房", undefined, catalog)).toBeUndefined();
    const renamed = [
      { assetId: "ast_room", assetKind: "asset" as const, name: "新病房", type: "scene" },
    ];
    expect(renderAssetMentionParts("@[asset:ast_room]", renamed)).toEqual([
      { type: "mention", text: "新病房", assetId: "ast_room", assetKind: "asset" },
    ]);
  });

  it("reports unresolved mention tokens without inventing refs", () => {
    expect(parseAssetMentions("@[asset:missing]", catalog)).toEqual({
      refs: [],
      unresolved: ["missing"],
    });
  });

  it("renders known asset mentions as display names without technical syntax", () => {
    const parts = renderAssetMentionParts(
      "@[asset:ast_role] enters @[asset:dst_blood] near @[asset:missing]",
      catalog,
    );

    expect(parts).toEqual([
      { type: "mention", text: "林晚", assetId: "ast_role", assetKind: "asset" },
      { type: "text", text: " enters " },
      {
        type: "mention",
        text: "林晚·染血",
        assetId: "dst_blood",
        assetKind: "derived_asset",
      },
      { type: "text", text: " near missing" },
    ]);
  });

  it("resolves labels by id even when stored asset kind is stale", () => {
    expect(resolveAssetLabel("dst_blood", "asset", catalog)).toEqual({
      assetId: "dst_blood",
      name: "林晚·染血",
      type: "character",
      assetKind: "derived_asset",
    });
  });

  it("resolves storyboard refs from structured fields before prompt mentions", () => {
    const result = resolveStoryboardAssetRefs(
      {
        assetIds: ["ast_room"],
        relatedAssetIds: ["ast_role"],
        visualPrompt: "@[asset:dst_blood]",
      },
      catalog,
    );

    expect(result).toEqual({
      refs: [
        { assetId: "ast_room", assetKind: "asset", order: 0 },
        { assetId: "ast_role", assetKind: "asset", order: 1 },
        { assetId: "dst_blood", assetKind: "derived_asset", order: 2 },
      ],
      unresolved: [],
    });
  });

  it("compiles join-ordered refs into stable @图 labels and canonical body replacements", () => {
    const compiled = compileStoryboardImagePrompt({
      prompt: "@图9 为错误角色, @[asset:ast_room] 内 @[asset:ast_role] 扶住 @[asset:林晚·染血]",
      refs: [
        { assetId: "ast_role", assetKind: "asset", order: 0 },
        { assetId: "ast_room", assetKind: "asset", order: 1 },
        { assetId: "dst_blood", assetKind: "derived_asset", order: 2 },
      ],
      catalog,
    });

    expect(compiled.prompt).toBe(
      "@图1 为林晚角色 @图2 为病房场景 @图3 为林晚·染血角色, @图2 内 @图1 扶住 @图3",
    );
    expect(compiled.labels).toEqual(["林晚", "病房", "林晚·染血"]);
  });

  it("canonicalizes @图N tokens and alias names into the single @[asset:ID] owner", () => {
    const out = canonicalizeStoryboardReferences(
      "@图10 远景，@图1 王大锤 从俯卧坐起，背包版 撑地",
      [
        { token: "@图1", assetId: "dst_bag", names: ["背包版", "王大锤"] },
        { token: "@图10", assetId: "ast_scene", names: ["石室"] },
      ],
    );
    // @图10 must not be clipped by @图1; the base identity name "王大锤" and the
    // derived name "背包版" both bind to the same canonical reference.
    expect(out).toBe(
      "@[asset:ast_scene] 远景，@[asset:dst_bag] @[asset:dst_bag] 从俯卧坐起，@[asset:dst_bag] 撑地",
    );
  });

  it("is idempotent on already-canonical text", () => {
    const text = "@[asset:dst_bag] 撑地";
    expect(
      canonicalizeStoryboardReferences(text, [
        { token: "@图1", assetId: "dst_bag", names: ["背包版"] },
      ]),
    ).toBe(text);
  });
});

describe("composeStoryboardImagePrompt（Qwen-Image 2.1 合成档）", () => {
  // 取自真实项目存库的分镜图提示词：头部 参考图 / 画面事实 两行倾倒，正文含风格段与「画面无字幕…」。
  const stored = [
    "参考图：@[asset:ast_role]",
    "画面事实：镜头静定，@[asset:ast_role]低头凝视手机；出租车后座；close_up；static；(开篇)@[asset:ast_role]靠窗低头凝视手机→拇指悬在键盘上方不落下→眼神发空；失魂落魄；车厢低鸣；关联对象：@[asset:ast_role]",
    "@[asset:ast_role] 为@[asset:ast_role]角色,",
    "",
    "【画面】特写构图，@[asset:ast_role] 坐于出租车后座，低头凝视手中手机，拇指悬停在键盘上方。",
    "",
    "【风格】真人实拍摄影，电影级摄影，电影级画面质感，画面无字幕、无水印、无标题叠字、无UI元素。",
  ].join("\n");
  const refs = [{ assetId: "ast_role", assetKind: "asset" as const, order: 0 }];

  it("写 Picture N 角色前言，正文里的资产 token 换成资产名，剔除杂质", () => {
    const { prompt, labels } = composeStoryboardImagePrompt({ prompt: stored, refs, catalog });
    expect(labels).toEqual(["林晚"]);
    expect(prompt).toContain("Picture 1 is a character reference sheet of 林晚");
    expect(prompt).toContain("ignore the sheet layout");
    expect(prompt).toContain("【画面】特写构图，林晚 坐于出租车后座");
    for (const junk of [
      "画面事实",
      "关联对象",
      "close_up",
      "(开篇)",
      "→",
      "@[asset",
      "ast_",
      "字幕",
      "水印",
      "@图",
    ]) {
      expect(prompt).not.toContain(junk);
    }
  });

  it("场景在前、角色在后时前言按顺序描述各自角色", () => {
    const { prompt } = composeStoryboardImagePrompt({
      prompt: stored,
      refs: [
        { assetId: "ast_room", assetKind: "asset", order: 0 },
        { assetId: "ast_role", assetKind: "asset", order: 1 },
      ],
      catalog,
    });
    expect(prompt).toContain("Picture 1 is a photograph of the location 病房");
    expect(prompt).toContain("Picture 2 is a character reference sheet of 林晚");
  });

  it("没有参考图时不写前言，只返回清洗后的正文", () => {
    const { prompt } = composeStoryboardImagePrompt({ prompt: stored, refs: [], catalog });
    expect(prompt.startsWith("【画面】")).toBe(true);
    expect(prompt).not.toContain("Picture");
  });

  it("正文缺失时退回「画面事实」里可见的子句，不带枚举与动作链", () => {
    const factsOnly =
      "参考图：@[asset:ast_role]\n画面事实：镜头静定，@[asset:ast_role]低头凝视手机；出租车后座；close_up；static；(开篇)@[asset:ast_role]低头→发空；关联对象：@[asset:ast_role]";
    const { prompt } = composeStoryboardImagePrompt({ prompt: factsOnly, refs, catalog });
    expect(prompt).toContain("镜头静定，林晚低头凝视手机");
    expect(prompt).toContain("出租车后座");
    expect(prompt).not.toContain("close_up");
    expect(prompt).not.toContain("→");
  });
});

describe("asset mention storage projection", () => {
  const twins = [
    { assetId: "ast_a1", assetKind: "asset" as const, name: "林晚", type: "character" },
    { assetId: "ast_a2", assetKind: "asset" as const, name: "林晚", type: "character" },
    { assetId: "ast_room", assetKind: "asset" as const, name: "病房", type: "scene" },
    { assetId: "ast_odd", assetKind: "asset" as const, name: "a]b", type: "prop" },
  ];

  it("canonicalize converts unique names, pinned names and preferred ids to ids and reports ambiguous/unresolved", () => {
    const result = canonicalizeAssetMentionTokens(
      "@[asset:病房] 内 @[asset:林晚] 遇见 @[asset:林晚] 与 @[asset:ast_room] 和 @[asset:缺失] @[asset:缺失]",
      twins,
    );
    expect(result.text).toBe(
      "@[asset:ast_room] 内 @[asset:林晚] 遇见 @[asset:林晚] 与 @[asset:ast_room] 和 @[asset:缺失] @[asset:缺失]",
    );
    expect(result.changed).toBe(true);
    expect(result.ambiguous).toEqual(["林晚"]);
    expect(result.unresolved).toEqual(["缺失"]);

    const pinned = canonicalizeAssetMentionTokens("@[asset:林晚]", twins, {
      pinned: new Map([["林晚", "ast_a2"]]),
    });
    expect(pinned).toEqual({
      text: "@[asset:ast_a2]",
      changed: true,
      unresolved: [],
      ambiguous: [],
    });

    const preferred = canonicalizeAssetMentionTokens("@[asset:林晚]", twins, {
      preferredIds: new Set(["ast_a1", "ast_room"]),
    });
    expect(preferred.text).toBe("@[asset:ast_a1]");
    const bothPreferred = canonicalizeAssetMentionTokens("@[asset:林晚]", twins, {
      preferredIds: new Set(["ast_a1", "ast_a2"]),
    });
    expect(bothPreferred.ambiguous).toEqual(["林晚"]);
    expect(bothPreferred.changed).toBe(false);

    const stalePin = canonicalizeAssetMentionTokens("@[asset:林晚]", twins, {
      pinned: new Map([["林晚", "ast_gone"]]),
    });
    expect(stalePin.ambiguous).toEqual(["林晚"]);

    expect(canonicalizeAssetMentionTokens(result.text, twins).changed).toBe(false);
    expect(canonicalizeAssetMentionTokens("no mention here", twins)).toEqual({
      text: "no mention here",
      changed: false,
      unresolved: [],
      ambiguous: [],
    });
  });

  it("editor text shows unique names only, and round-trips back to ids", () => {
    const stored = "@[asset:ast_room] @[asset:ast_a1] @[asset:ast_odd] @[asset:ghost]";
    const editor = assetMentionTextForEditor(stored, twins);
    expect(editor).toBe("@[asset:病房] @[asset:ast_a1] @[asset:ast_odd] @[asset:ghost]");
    expect(canonicalizeAssetMentionTokens(editor, twins).text).toBe(stored);
  });
});
