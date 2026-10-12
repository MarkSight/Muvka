import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { needsAdoption, shouldRenderCandidateStrip } from "@/components/mediaCandidateStripModel";
import { groupMediaCandidates } from "@/lib/client/assetProjection";
import { describe, expect, it, vi } from "vitest";
import {
  adoptCandidateWithGateConfirm,
  adoptTrackCandidateWithConfirm,
  canonicalizeBareAssetIds,
  classifyStoryboardAssetLinks,
  durationAdjustmentCount,
  findUnnamedAssetIds,
  formatVisualPromptForDisplay,
  isTrackVideoUngenerated,
  mergeAssetMentionCatalogs,
  promoteStoryboardAssetToImageReference,
  storyboardReferencedExtraAssets,
} from "./candidateAdoption";

describe("adoptCandidateWithGateConfirm", () => {
  it("adopts with a plain PATCH when the gate lets it through", async () => {
    const request = vi.fn(async () => ({}));
    const confirm = vi.fn(async () => true);

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/projects/p1/media-candidates/mcd_1", {
      method: "PATCH",
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("asks for confirmation on a gate warning and then posts select with confirmed", async () => {
    const request = vi.fn(async (_path: string, init?: { method?: string }) => {
      if (init?.method === "PATCH") throw new Error("visual_gate_confirmation_required");
      return {};
    });
    const confirm = vi.fn(async () => true);

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(confirm).toHaveBeenCalledTimes(1);
    const second = request.mock.calls[1] as unknown as [string, { method: string; json: unknown }];
    expect(second[0]).toBe("/api/projects/p1/media-candidates/mcd_1/select");
    expect(second[1].method).toBe("POST");
    expect(second[1].json).toMatchObject({ confirmed: true, actor: "user" });
  });

  it("sends nothing more when the user declines the confirmation", async () => {
    const request = vi.fn(async () => {
      throw new Error("visual_gate_confirmation_required");
    });

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm: async () => false,
    });

    expect(outcome).toBe("cancelled");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rethrows every other failure untouched", async () => {
    const request = vi.fn(async () => {
      throw new Error("candidate_not_selectable");
    });
    await expect(
      adoptCandidateWithGateConfirm({
        request,
        projectId: "p1",
        candidateId: "mcd_1",
        confirm: async () => true,
      }),
    ).rejects.toThrow("candidate_not_selectable");
  });
});

describe("storyboardReferencedExtraAssets", () => {
  const all = [{ id: "a1" }, { id: "a2" }, { id: "a3" }];

  it("returns referenced base assets that the episode asset list lacks", () => {
    const extras = storyboardReferencedExtraAssets([{ id: "a1" }], all, [
      { assetId: "a1", assetKind: "asset" },
      { assetId: "a2", assetKind: "asset" },
      { assetId: "a2", assetKind: "asset" },
      { assetId: "d9", assetKind: "derived_asset" },
    ]);
    expect(extras.map((asset) => asset.id)).toEqual(["a2"]);
  });

  it("is empty when there are no references or the project list is unknown", () => {
    expect(storyboardReferencedExtraAssets([], all, [])).toEqual([]);
    expect(
      storyboardReferencedExtraAssets([], [], [{ assetId: "a2", assetKind: "asset" }]),
    ).toEqual([]);
  });
});

describe("durationAdjustmentCount", () => {
  it("counts adjusted tracks and ignores malformed responses", () => {
    expect(
      durationAdjustmentCount({
        durationAdjustments: [
          { trackId: "t1", fromSec: 15, toSec: 10 },
          { trackId: "t2", fromSec: 1, toSec: 2 },
        ],
      }),
    ).toBe(2);
    expect(durationAdjustmentCount({ durationAdjustments: [] })).toBe(0);
    expect(durationAdjustmentCount({})).toBe(0);
    expect(durationAdjustmentCount(null)).toBe(0);
  });
});

describe("candidate list gateStatus reaches the card strip", () => {
  it("keeps gateStatus through grouping and still offers adoption with no selected candidate", () => {
    const grouped = groupMediaCandidates([
      {
        id: "mcd_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "image",
        filePath: "storage/images/1.png",
        state: "succeeded",
        gateStatus: "unavailable",
      },
    ]);
    const list = grouped.get("storyboard:sb_1:image") ?? [];
    expect(list[0]?.gateStatus).toBe("unavailable");
    // 单张、未采用：候选条仍要渲染，卡片上才有「采用」入口。
    expect(needsAdoption(list)).toBe(true);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: list.length,
        isAudio: false,
        hasBackfillEntry: false,
        hasUnadopted: needsAdoption(list),
      }),
    ).toBe(true);
  });
});

describe("isTrackVideoUngenerated", () => {
  const track = { id: "t1", prompt: "a prompt", selectedCandidateId: null as string | null };

  it("counts a track with a prompt but no selected or succeeded candidate", () => {
    expect(isTrackVideoUngenerated(track, [])).toBe(true);
    expect(isTrackVideoUngenerated(track, [{ state: "failed" }, { state: "running" }])).toBe(true);
  });

  it("excludes a track that has a succeeded candidate even if none is selected", () => {
    expect(isTrackVideoUngenerated(track, [{ state: "failed" }, { state: "succeeded" }])).toBe(
      false,
    );
  });

  it("excludes a track with a selected candidate", () => {
    expect(isTrackVideoUngenerated({ ...track, selectedCandidateId: "c1" }, [])).toBe(false);
  });

  it("excludes a track without a prompt", () => {
    expect(isTrackVideoUngenerated({ ...track, prompt: "" }, [])).toBe(false);
  });
});

describe("storyboard asset roles (F-099 / F-102)", () => {
  const catalog = [
    { assetId: "ast_hero", assetKind: "asset" as const, name: "Hero", type: "character" },
    { assetId: "ast_side", assetKind: "asset" as const, name: "Sidekick", type: "character" },
    { assetId: "ast_room", assetKind: "asset" as const, name: "Room", type: "scene" },
    { assetId: "ast_cup", assetKind: "asset" as const, name: "Cup", type: "prop" },
    { assetId: "ast_hat", assetKind: "asset" as const, name: "Hat", type: "prop" },
  ];
  const link = (assetId: string, order: number) => ({
    storyboardId: "sb1",
    assetId,
    assetKind: "asset",
    order,
  });
  const links = [
    link("ast_room", 0),
    link("ast_hero", 1),
    link("ast_side", 2),
    link("ast_cup", 3),
    link("ast_hat", 4),
  ];

  it("with two characters, marks both character boards as image references and the scene as a mention (D-313)", () => {
    const roles = classifyStoryboardAssetLinks(links, catalog);
    expect(roles.map((entry) => [entry.link.assetId, entry.role])).toEqual([
      ["ast_room", "mention"],
      ["ast_hero", "image"],
      ["ast_side", "image"],
      ["ast_cup", "mention"],
      ["ast_hat", "mention"],
    ]);
  });

  it("marks every link as an image reference when there are at most two", () => {
    const roles = classifyStoryboardAssetLinks(links.slice(0, 2), catalog);
    expect(roles.every((entry) => entry.role === "image")).toBe(true);
  });

  it("with one character, marks scene and character as image references", () => {
    const roles = classifyStoryboardAssetLinks(
      [link("ast_room", 0), link("ast_hero", 1), link("ast_cup", 2)],
      catalog,
    );
    expect(roles.map((entry) => entry.role)).toEqual(["image", "image", "mention"]);
  });

  it("promoting a third character writes the new order back with that character first among characters", () => {
    const withThird = [...links, link("ast_extra", 5)];
    const ids = promoteStoryboardAssetToImageReference(withThird, "ast_extra", [
      ...catalog,
      { assetId: "ast_extra", assetKind: "asset" as const, name: "Extra", type: "character" },
    ]);
    // 被点的角色排到角色首位并顶掉第二个角色板；场景排在最前仍是文字提及。
    expect(ids).toEqual(["ast_room", "ast_extra", "ast_hero", "ast_side", "ast_cup", "ast_hat"]);
  });

  it("returns null when promoting would not change the image references", () => {
    expect(promoteStoryboardAssetToImageReference(links, "ast_cup", catalog)).toBeNull();
    expect(promoteStoryboardAssetToImageReference(links, "ast_room", catalog)).toBeNull();
    expect(promoteStoryboardAssetToImageReference(links, "ast_hero", catalog)).toBeNull();
    expect(promoteStoryboardAssetToImageReference(links, "ast_side", catalog)).toBeNull();
  });
});

describe("asset names instead of ast_ ids (F-102)", () => {
  const catalog = [
    { assetId: "ast_hero", assetKind: "asset" as const, name: "Hero", type: "character" },
  ];

  it("turns bare ast ids (with or without @) into canonical mention tokens", () => {
    expect(canonicalizeBareAssetIds("@ast_hero walks, ast_hero waves", catalog)).toBe(
      "@[asset:ast_hero] walks, @[asset:ast_hero] waves",
    );
  });

  it("leaves already canonical tokens and unknown ids untouched", () => {
    const text = "@[asset:ast_hero] meets ast_unknown";
    expect(canonicalizeBareAssetIds(text, catalog)).toBe(text);
  });

  it("merges catalogs without duplicating the same asset", () => {
    const merged = mergeAssetMentionCatalogs(catalog, [
      ...catalog,
      { assetId: "ast_far", assetKind: "asset" as const, name: "Far", type: "scene" },
    ]);
    expect(merged.map((item) => item.assetId)).toEqual(["ast_hero", "ast_far"]);
  });
});

describe("adoptTrackCandidateWithConfirm (F-106)", () => {
  const base = "/api/projects/p1/tracks/trk_1/candidates/cnd_1/select";

  it("adopts with one plain POST when the gate lets it through", async () => {
    const request = vi.fn(async () => ({}));
    const confirm = vi.fn(async () => true);

    const outcome = await adoptTrackCandidateWithConfirm({
      request,
      projectId: "p1",
      trackId: "trk_1",
      candidateId: "cnd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(base, { method: "POST", json: {} });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms on 409 and resubmits with confirmed and a reason", async () => {
    const request = vi.fn(async (_path: string, init?: { json?: unknown }) => {
      if (!(init?.json as { confirmed?: boolean } | undefined)?.confirmed)
        throw new Error("visual_gate_confirmation_required");
      return {};
    });
    const confirm = vi.fn(async () => true);

    const outcome = await adoptTrackCandidateWithConfirm({
      request,
      projectId: "p1",
      trackId: "trk_1",
      candidateId: "cnd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(confirm).toHaveBeenCalledTimes(1);
    const second = request.mock.calls[1] as unknown as [string, { json: Record<string, unknown> }];
    expect(second[0]).toBe(base);
    expect(second[1].json).toMatchObject({ confirmed: true });
    expect(String(second[1].json.reason).length).toBeGreaterThan(0);
  });

  it("stops when the user declines and rethrows other errors", async () => {
    const declined = vi.fn(async () => {
      throw new Error("visual_gate_confirmation_required");
    });
    expect(
      await adoptTrackCandidateWithConfirm({
        request: declined,
        projectId: "p1",
        trackId: "trk_1",
        candidateId: "cnd_1",
        confirm: async () => false,
      }),
    ).toBe("cancelled");
    expect(declined).toHaveBeenCalledTimes(1);

    await expect(
      adoptTrackCandidateWithConfirm({
        request: async () => {
          throw new Error("candidate_visual_mismatch");
        },
        projectId: "p1",
        trackId: "trk_1",
        candidateId: "cnd_1",
        confirm: async () => true,
      }),
    ).rejects.toThrow("candidate_visual_mismatch");
  });
});

describe("video track adoption wiring (source tripwire)", () => {
  it("adopts video candidates through the dedicated route, never PATCH tracks", () => {
    const page = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    expect(page).toContain("adoptTrackCandidateWithConfirm({");
    expect(page).toContain("t.trackVideoGateConfirmAdopt");
    expect(page).not.toContain("json: { selectedCandidateId: input.candidateId }");
  });
});

describe("formatVisualPromptForDisplay", () => {
  const headings = {
    scene_and_framing: "Scene and framing",
    subject_and_action: "Subject and action",
    lighting: "Lighting",
    style: "Style",
  };
  const topHeadings = {
    role: "Role",
    character_reference: "Character reference",
    continuity_rules: "Continuity rules",
    negative: "Negative constraints",
  };
  const genericHeading = "Other details";
  const opts = { headings, topHeadings, genericHeading };
  const shotSizeText = (v: string) => (v === "extreme_close_up" ? "Extreme close-up" : v);
  const json = JSON.stringify({
    role: "You are a cinematographer.",
    shot: {
      scene_and_framing: "Rain street, extreme_close_up on the hands",
      subject_and_action: "@img1 lifts the cup",
      lighting: "Cold side light",
      style: "",
    },
    negative: "no subtitles",
  });

  it("把 shot 段落键换成本地化标题，不再露出原始键名", () => {
    const out = formatVisualPromptForDisplay(json, { ...opts, shotSizeText });
    expect(out).toContain("Scene and framing: Rain street, Extreme close-up on the hands");
    expect(out).toContain("Subject and action: @img1 lifts the cup");
    expect(out).toContain("Lighting: Cold side light");
    expect(out).not.toMatch(/scene_and_framing|subject_and_action|extreme_close_up/);
    expect(out).not.toContain("Style:");
  });

  it("不是该形态的 JSON 或普通文本原样返回", () => {
    expect(formatVisualPromptForDisplay("a plain prompt", { ...opts, shotSizeText })).toBe(
      "a plain prompt",
    );
    expect(formatVisualPromptForDisplay("[1]", { ...opts, shotSizeText })).toBe("[1]");
    expect(formatVisualPromptForDisplay("{}", { ...opts, shotSizeText })).toBe("{}");
    expect(formatVisualPromptForDisplay("{broken", { ...opts, shotSizeText })).toBe("{broken");
  });

  it("含 character_reference / continuity_rules / negative 与未知字段时不露键名与 JSON 符号", () => {
    const full = JSON.stringify({
      role: "You are a cinematographer.",
      shot: { scene_and_framing: "Boardroom", extra_shot_key: "shallow focus" },
      character_reference: { lin: "@img1 wears a grey suit", tags: ["calm", "tense"] },
      continuity_rules: ["keep the cup on the left", "same suit"],
      mystery_field: { inner_key: "hidden value" },
      negative: "no subtitles, no watermark",
    });
    const out = formatVisualPromptForDisplay(full, { ...opts, shotSizeText });
    expect(out).toContain("Character reference: @img1 wears a grey suit; calm; tense");
    expect(out).toContain("Continuity rules: keep the cup on the left; same suit");
    expect(out).toContain("Other details: shallow focus");
    expect(out).toContain("Other details: hidden value");
    expect(out.endsWith("Negative constraints: no subtitles, no watermark")).toBe(true);
    expect(out).not.toMatch(
      /character_reference|continuity_rules|negative"|mystery_field|inner_key|extra_shot_key|[{}[\]"]/,
    );
  });

  it("只有未知字段的 JSON 也不回退成原始 JSON", () => {
    const out = formatVisualPromptForDisplay('{"foo":1}', { ...opts, shotSizeText });
    expect(out).toBe("Other details: 1");
  });

  describe("真实形态：文字前缀 + JSON 块", () => {
    const enumText = (v: string) => ({ full: "Full shot", push_in: "Push in" })[v] ?? v;
    const o = { ...opts, shotSizeText, enumText };
    const prefix =
      "参考图：@[asset:ast_62b7]、@[asset:ast_df0d]\n画面事实：两名保安上前→架住@[asset:ast_df0d]；full；push_in；(承接上镜:宣判后)";
    const json = `{ "role": "R", "shot": {"lighting": "Cold"}, "character_reference": "ref", "continuity_rules": "same", "negative": "no UI text" }`;

    it("前缀原样保留并本地化枚举段，JSON 部分按字段格式化", () => {
      const out = formatVisualPromptForDisplay(`${prefix}\n${json}`, o);
      expect(out).toContain("参考图：@[asset:ast_62b7]、@[asset:ast_df0d]");
      expect(out).toContain("；Full shot；Push in；(承接上镜:宣判后)");
      expect(out).toContain("Lighting: Cold");
      expect(out.endsWith("Negative constraints: no UI text")).toBe(true);
      expect(out).not.toMatch(/character_reference|continuity_rules|[{}"]/);
    });

    it("只有前缀（含以句号结尾的中文句）时不动正文，仅本地化枚举", () => {
      const text = `${prefix}\n保持 @[asset:ast_62b7] 面部特征完全一致。`;
      const out = formatVisualPromptForDisplay(text, o);
      expect(out).toBe(text.replace("full；push_in", "Full shot；Push in"));
    });

    it("纯中文无 JSON 原样返回；正文里的普通英文词不被替换", () => {
      expect(formatVisualPromptForDisplay("全景，大厅。", o)).toBe("全景，大厅。");
      expect(formatVisualPromptForDisplay("a full room；wide", o)).toBe("a full room；wide");
    });

    it("花括号不构成可解析 JSON 时返回原文", () => {
      expect(formatVisualPromptForDisplay("前缀 {不是json} 后缀", o)).toBe("前缀 {不是json} 后缀");
    });
  });
});

describe("findUnnamedAssetIds", () => {
  const catalog = [
    { assetId: "ast_a", assetKind: "asset" as const, name: "A", type: "prop" as const },
  ];
  it("挂接行与提示词里目录没有的 id 都算缺口，已命名的不算，结果去重排序", () => {
    const links = [
      { assetId: "ast_a", assetKind: "asset", order: 0 },
      { assetId: "ast_z1", assetKind: "asset", order: 1 },
    ];
    const texts = ["参考图：@[asset:ast_b2]、ast_a、@ast_z1", "无引用"];
    expect(findUnnamedAssetIds(links, texts, catalog)).toEqual(["ast_b2", "ast_z1"]);
    expect(findUnnamedAssetIds([], ["纯中文"], catalog)).toEqual([]);
  });
});
