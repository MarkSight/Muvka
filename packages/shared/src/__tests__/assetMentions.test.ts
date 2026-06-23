import { describe, expect, it } from "vitest";
import {
  canonicalizeStoryboardReferences,
  compileStoryboardImagePrompt,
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

  it("resolves legacy name mentions and derived asset mentions through the catalog", () => {
    expect(parseAssetMentions("@[asset:病房] 内 @[asset:林晚·染血]", catalog)).toEqual({
      refs: [
        { assetId: "ast_room", assetKind: "asset" },
        { assetId: "dst_blood", assetKind: "derived_asset" },
      ],
      unresolved: [],
    });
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
        visualPrompt: "@[asset:林晚·染血]",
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
