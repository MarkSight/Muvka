import type { GenerationInputRole } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  ASSET_PICKER_PAGE_SIZE,
  type AssetPickerItem,
  appendPickerSelection,
  inferReferenceRole,
  mergeAssetPage,
  pickerAssetsUrl,
  pickerSelectionKey,
  pickerSelectionsFromRecipe,
  removePickerSelection,
  roleOptionsForAsset,
  toComposerReferenceOption,
} from "./assetPickerModel";

/* D-014/C-007：role 推断、同版本同 role 去重、ordinal 重排、URL 构造与分页拼接。 */

function asset(id: string, overrides: Partial<AssetPickerItem> = {}): AssetPickerItem {
  return {
    id,
    mediaKind: "image",
    mediaType: "image/png",
    byteLength: 1024,
    width: 1024,
    height: 1024,
    durationMs: null,
    fps: null,
    hasAudioTrack: false,
    createdAt: 0,
    sourceKind: null,
    displayName: null,
    ...overrides,
  };
}

describe("assetPickerModel.inferReferenceRole", () => {
  it("maps the three media kinds to their reference roles", () => {
    expect(inferReferenceRole("image")).toBe("reference_image");
    expect(inferReferenceRole("video")).toBe("reference_video");
    expect(inferReferenceRole("audio")).toBe("reference_audio");
  });

  it("falls back to the generic image reference for unknown kinds", () => {
    expect(inferReferenceRole("model")).toBe("reference_image");
    expect(inferReferenceRole("")).toBe("reference_image");
  });
});

describe("assetPickerModel.roleOptionsForAsset", () => {
  it("puts the inferred role first and offers all six roles without dupes", () => {
    const options = roleOptionsForAsset("video");
    expect(options[0]).toBe("reference_video");
    expect(new Set(options).size).toBe(6);
    expect(options).toContain("first_frame");
    expect(options).toContain("edit_target");
  });
});

describe("assetPickerModel.pickerAssetsUrl", () => {
  it("returns null when the project tab lacks its project", () => {
    expect(pickerAssetsUrl("project", { projectId: null })).toBeNull();
  });

  it("builds the private tab URL with the C-007 page size", () => {
    expect(pickerAssetsUrl("private")).toBe(
      `/api/creation/assets?tab=private&limit=${ASSET_PICKER_PAGE_SIZE}`,
    );
    expect(ASSET_PICKER_PAGE_SIZE).toBe(40);
  });

  it("carries the project scope param and the cursor", () => {
    const project =
      pickerAssetsUrl("project", { projectId: "prj_1", limit: 10, cursor: "c1" }) ?? "";
    expect(project).toContain("tab=project");
    expect(project).toContain("projectId=prj_1");
    expect(project).toContain("limit=10");
    expect(project).toContain("cursor=c1");
  });
});

describe("assetPickerModel.appendPickerSelection", () => {
  it("appends with the next ordinal, the media type label and a placeholder hash", () => {
    const first = appendPickerSelection([], asset("mv_a"), "reference_image");
    expect(first).toHaveLength(1);
    expect(first[0]).toEqual({
      mediaVersionId: "mv_a",
      role: "reference_image",
      ordinal: 0,
      label: "image/png",
      frozenHash: "client-pending:mv_a",
    });
    const second = appendPickerSelection(first, asset("mv_b"), "reference_video");
    expect(second[1]?.ordinal).toBe(1);
    expect(second[1]?.frozenHash).toBe("client-pending:mv_b");
  });

  it("prefers the picked file name as the label when the caller provides one", () => {
    // 20260925: uploads pass the file name so the reference thumbnails and
    // the prompt's @-mentions show it.
    const withLabel = appendPickerSelection(
      [],
      { id: "mv_up", mediaType: "image/png", label: " poster.png " },
      "reference_image",
    );
    expect(withLabel[0]?.label).toBe("poster.png");
    const fallback = appendPickerSelection(
      [],
      { id: "mv_p", mediaType: "image/png" },
      "reference_image",
    );
    expect(fallback[0]?.label).toBe("image/png");
  });

  it("dedupes the same version under the same role", () => {
    const once = appendPickerSelection([], asset("mv_a"), "reference_image");
    const twice = appendPickerSelection(once, asset("mv_a"), "reference_image");
    expect(twice).toHaveLength(1);
    expect(twice[0]?.ordinal).toBe(0);
  });

  it("allows the same version under a different role (capability validates later)", () => {
    const selections = appendPickerSelection([], asset("mv_a"), "reference_image");
    const both = appendPickerSelection(selections, asset("mv_a"), "edit_target");
    expect(both).toHaveLength(2);
    expect(both.map((entry) => entry.role).sort()).toEqual(["edit_target", "reference_image"]);
  });

  it("renumbers ordinals after a removal so appends stay gapless", () => {
    let selections = appendPickerSelection([], asset("mv_a"), "reference_image");
    selections = appendPickerSelection(selections, asset("mv_b"), "reference_image");
    selections = appendPickerSelection(selections, asset("mv_c"), "reference_image");
    selections = removePickerSelection(selections, pickerSelectionKey("mv_a", "reference_image"));
    expect(selections.map((entry) => entry.mediaVersionId)).toEqual(["mv_b", "mv_c"]);
    expect(selections.map((entry) => entry.ordinal)).toEqual([0, 1]);
  });

  it("never mutates the input list", () => {
    const before = appendPickerSelection([], asset("mv_a"), "reference_image");
    const snapshot = [...before];
    appendPickerSelection(before, asset("mv_b"), "reference_image");
    expect(before).toEqual(snapshot);
  });
});

describe("assetPickerModel.removePickerSelection", () => {
  it("removes by identity key only (version+role pair)", () => {
    let selections = appendPickerSelection([], asset("mv_a"), "reference_image");
    selections = appendPickerSelection(selections, asset("mv_a"), "edit_target");
    const removed = removePickerSelection(
      selections,
      pickerSelectionKey("mv_a", "reference_image"),
    );
    expect(removed).toHaveLength(1);
    expect(removed[0]?.role).toBe("edit_target");
    expect(removed[0]?.ordinal).toBe(0);
  });
});

describe("assetPickerModel.mergeAssetPage", () => {
  it("concatenates cursor pages and drops ids already present", () => {
    const pageOne = [asset("mv_1"), asset("mv_2")];
    const pageTwo = [asset("mv_2"), asset("mv_3")];
    const merged = mergeAssetPage(pageOne, pageTwo);
    expect(merged.map((entry) => entry.id)).toEqual(["mv_1", "mv_2", "mv_3"]);
  });

  it("does not mutate either input", () => {
    const current = [asset("mv_1")];
    const page = [asset("mv_1")];
    mergeAssetPage(current, page);
    expect(current).toHaveLength(1);
    expect(page).toHaveLength(1);
  });
});

describe("assetPickerModel.pickerSelectionsFromRecipe", () => {
  it("derives the already-added identity keys from recipe inputs", () => {
    const keys = pickerSelectionsFromRecipe([
      {
        mediaVersionId: "mv_a",
        role: "reference_image" as GenerationInputRole,
        ordinal: 0,
        frozenHash: "h",
      },
    ]);
    expect(keys.has("mv_a:reference_image")).toBe(true);
    expect(keys.has("mv_a:edit_target")).toBe(false);
  });
});

describe("assetPickerModel.toComposerReferenceOption (20260926 @ 菜单修复)", () => {
  it("keeps the asset id and kind so the composer can render and re-add it", () => {
    const option = toComposerReferenceOption(asset("mv_1", { displayName: "合影.png" }));
    expect(option.id).toBe("mv_1");
    expect(option.mediaKind).toBe("image");
    expect(option.mediaType).toBe("image/png");
    expect(option.displayName).toBe("合影.png");
  });

  it("falls back to the picker label when a generated output has no file name", () => {
    const option = toComposerReferenceOption({
      ...asset("mv_2", { mediaKind: "video", mediaType: "video/mp4", displayName: null }),
      label: "分镜 2",
    });
    expect(option.displayName).toBe("分镜 2");
  });

  it("never emits a blank media type when the server row carries an empty string", () => {
    expect(toComposerReferenceOption(asset("mv_3", { mediaType: "" })).mediaType).toBe("image/png");
    expect(
      toComposerReferenceOption(asset("mv_4", { mediaKind: "video", mediaType: "" })).mediaType,
    ).toBe("video/mp4");
    expect(
      toComposerReferenceOption(asset("mv_5", { mediaKind: "audio", mediaType: "" })).mediaType,
    ).toBe("audio/mpeg");
  });
});
