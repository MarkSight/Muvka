/**
 * Asset inspector model (首页会话式生成与项目选择 D-008/D-015/C-008,
 * T-E06-F08-038).
 *
 * Pure logic for the archive preview copy, the target gating and the
 * two-step dangerous-action confirmation, so `CreationAssetInspector` stays a
 * props-driven renderer (D-012: the inspector never owns archive business
 * logic — preview/commit are parent-owned API calls).
 */

import type { AssetPickerItem } from "./assetPickerModel";

/** Fields the inspector needs from the C-008 preview plan. */
export interface ArchivePreviewState {
  mediaVersionId: string;
  targetProjectId: string;
  targetScopeId?: string;
  /** false → the version already has a project membership (重复归档). */
  newMembership: boolean;
  /** C-008 contract: always true — archival is a visibility relation. */
  noByteCopy: boolean;
  lineageVersionIds: string[];
}

/** Which scopes currently contain the version (membership 归属, props-driven). */
export interface InspectorMembership {
  scopeKind: "private" | "project";
  label: string;
}

export interface ArchivePreviewCopy {
  /** "new" → a membership will be created; "existing" → already a project asset. */
  status: "new" | "existing";
  /** Whether the no-byte-copy declaration line renders (C-008 contract). */
  noByteCopy: boolean;
  /** Interpolation value for the lineage-count line (null when none). */
  lineageCount: number | null;
}

/**
 * Maps the preview plan to the announcement copy. `noByteCopy` false never
 * happens on the C-008 contract; if it ever did, the copy still declares the
 * truth instead of hiding it.
 */
export function archivePreviewCopy(preview: ArchivePreviewState): ArchivePreviewCopy {
  if (!preview.newMembership) {
    return { status: "existing", noByteCopy: false, lineageCount: null };
  }
  return {
    status: "new",
    noByteCopy: preview.noByteCopy,
    lineageCount: preview.lineageVersionIds.length,
  };
}

/** A preview can only be requested with a selected version AND a target project. */
export function canRequestPreview(
  version: Pick<AssetPickerItem, "id"> | null,
  projectId: string | null,
): boolean {
  return version !== null && typeof projectId === "string" && projectId.trim() !== "";
}

/** Finds a version DTO in the parent-merged asset pages (session tabs included). */
export function findAssetVersionById(
  items: readonly AssetPickerItem[],
  versionId: string | null,
): AssetPickerItem | null {
  if (!versionId) return null;
  return items.find((item) => item.id === versionId) ?? null;
}

export type RemoveConfirmState = "idle" | "armed";

/** First press arms the dangerous action ("移除…" → "确认移除？"). */
export function armRemoveConfirm(state: RemoveConfirmState): RemoveConfirmState {
  return state === "idle" ? "armed" : state;
}

/** Dismissing (cancel, another press target, or a new version) resets it. */
export function disarmRemoveConfirm(state: RemoveConfirmState): RemoveConfirmState {
  return "idle";
}
