import { describe, expect, it } from "vitest";
import type { AssetPickerItem } from "./assetPickerModel";
import {
  type ArchivePreviewState,
  archivePreviewCopy,
  armRemoveConfirm,
  canRequestPreview,
  disarmRemoveConfirm,
  findAssetVersionById,
} from "./creationAssetInspectorModel";

/* C-008/D-015：预览文案（new/existing/lineage/noByteCopy）、目标门控、两步确认。 */

function version(id: string): AssetPickerItem {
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
    sourceKind: "generation_output",
    displayName: null,
  };
}

function preview(overrides: Partial<ArchivePreviewState> = {}): ArchivePreviewState {
  return {
    mediaVersionId: "mv_1",
    targetProjectId: "prj_1",
    targetScopeId: "scope_1",
    newMembership: true,
    noByteCopy: true,
    lineageVersionIds: [],
    ...overrides,
  };
}

describe("creationAssetInspectorModel.archivePreviewCopy", () => {
  it("declares a new membership, the no-byte-copy contract and the lineage count", () => {
    const copy = archivePreviewCopy(preview({ lineageVersionIds: ["mv_0", "mv_0b"] }));
    expect(copy.status).toBe("new");
    expect(copy.noByteCopy).toBe(true);
    expect(copy.lineageCount).toBe(2);
  });

  it("reads an existing membership as 'already a project asset' with no extra lines", () => {
    const copy = archivePreviewCopy(preview({ newMembership: false, lineageVersionIds: ["mv_0"] }));
    expect(copy.status).toBe("existing");
    expect(copy.noByteCopy).toBe(false);
    expect(copy.lineageCount).toBeNull();
  });

  it("hides the lineage line when the plan carries no lineage versions", () => {
    expect(archivePreviewCopy(preview()).lineageCount).toBe(0);
  });
});

describe("creationAssetInspectorModel.canRequestPreview", () => {
  it("requires both a selected version and a non-empty target project", () => {
    expect(canRequestPreview(version("mv_1"), "prj_1")).toBe(true);
    expect(canRequestPreview(null, "prj_1")).toBe(false);
    expect(canRequestPreview(version("mv_1"), null)).toBe(false);
    expect(canRequestPreview(version("mv_1"), "   ")).toBe(false);
  });
});

describe("creationAssetInspectorModel.findAssetVersionById", () => {
  const items = [version("mv_1"), version("mv_2")];

  it("finds a version by id", () => {
    expect(findAssetVersionById(items, "mv_2")?.id).toBe("mv_2");
  });

  it("returns null on a miss or an absent id", () => {
    expect(findAssetVersionById(items, "mv_ghost")).toBeNull();
    expect(findAssetVersionById(items, null)).toBeNull();
  });
});

describe("creationAssetInspectorModel two-step remove confirmation", () => {
  it("arms once and stays armed", () => {
    expect(armRemoveConfirm("idle")).toBe("armed");
    expect(armRemoveConfirm("armed")).toBe("armed");
  });

  it("disarm always resets to idle", () => {
    expect(disarmRemoveConfirm("armed")).toBe("idle");
    expect(disarmRemoveConfirm("idle")).toBe("idle");
  });
});
