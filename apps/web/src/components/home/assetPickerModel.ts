/**
 * Asset picker model (首页会话式生成与项目选择 D-008/D-014/C-007,
 * T-E06-F06-036).
 *
 * Pure logic only — tab/URL construction, role inference, dedupe-on-append,
 * ordinal renumbering and cursor-page merging live here so `AssetPicker`
 * stays a props-driven component and the Shell stays the single fetch/state
 * owner (D-012). The picker never fetches and never touches provider names.
 */

import type { GenerationInputRole } from "@markartland/shared";

/** The four D-014 tabs. "upload" is transport-injected (no upload API here). */
export type AssetPickerTab = "upload" | "session" | "private" | "project";

/** Fields the picker needs from the `GET /api/creation/assets` DTO (C-007). */
export interface AssetPickerItem {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
}

/** Fields the project tab needs from a project row (D-014 先选有权项目). */
export interface PickerProject {
  id: string;
  name: string;
}

/** C-007 资产 40/页 (设计文档：资产 40/页). */
export const ASSET_PICKER_PAGE_SIZE = 40;

/**
 * Builds the `GET /api/creation/assets` URL. Returns null when the tab's
 * required parameter is missing (session needs threadId, project needs
 * projectId) so callers never fire a request that can only 400.
 */
export function pickerAssetsUrl(
  tab: AssetPickerTab,
  options: {
    threadId?: string | null;
    projectId?: string | null;
    cursor?: string | null;
    limit?: number;
  } = {},
): string | null {
  if (tab === "upload") return null;
  const threadId = options.threadId?.trim();
  const projectId = options.projectId?.trim();
  if (tab === "session" && !threadId) return null;
  if (tab === "project" && !projectId) return null;
  const params = new URLSearchParams();
  params.set("tab", tab);
  if (tab === "session" && threadId) params.set("threadId", threadId);
  if (tab === "project" && projectId) params.set("projectId", projectId);
  params.set("limit", String(options.limit ?? ASSET_PICKER_PAGE_SIZE));
  if (options.cursor) params.set("cursor", options.cursor);
  return `/api/creation/assets?${params.toString()}`;
}

/**
 * D-014 role inference from the asset's media kind. An unknown kind falls
 * back to the generic image reference instead of throwing — the role dropdown
 * always lets the user correct the choice.
 */
export function inferReferenceRole(mediaKind: string): GenerationInputRole {
  switch (mediaKind) {
    case "video":
      return "reference_video";
    case "audio":
      return "reference_audio";
    default:
      return "reference_image";
  }
}

/** All six D-014/D-016 roles the user may pick instead of the inferred one. */
export const PICKER_ROLE_OPTIONS: readonly GenerationInputRole[] = [
  "reference_image",
  "reference_video",
  "reference_audio",
  "first_frame",
  "last_frame",
  "edit_target",
];

/** Dropdown options with the inferred role first, then the remaining roles. */
export function roleOptionsForAsset(mediaKind: string): GenerationInputRole[] {
  const inferred = inferReferenceRole(mediaKind);
  return [inferred, ...PICKER_ROLE_OPTIONS.filter((role) => role !== inferred)];
}

/**
 * Stable identity of a reference: the same version under the same role is one
 * input (D-014 同版本同角色去重). Mirrors the composer's `referenceInputKey`.
 */
export function pickerSelectionKey(mediaVersionId: string, role: GenerationInputRole): string {
  return `${mediaVersionId}:${role}`;
}

/**
 * The recipe-input shape the picker appends (D-016 `GenerationRecipeInput`).
 * `frozenHash` is a client placeholder — the server overwrites it with the
 * version row's real sha256 at submit time (D-024 服务端裁决), so no client
 * value can fake a freeze.
 */
export interface PickerSelection {
  mediaVersionId: string;
  role: GenerationInputRole;
  ordinal: number;
  label?: string;
  frozenHash: string;
}

/** Reindexes ordinals to 0..n-1 preserving the given display order. */
function renumber(selections: readonly PickerSelection[]): PickerSelection[] {
  return selections.map((selection, index) =>
    selection.ordinal === index ? selection : { ...selection, ordinal: index },
  );
}

/**
 * Appends one asset under `role`, dropping a duplicate (same version + same
 * role) no-op and renumbering ordinals. Different roles of the same version
 * are allowed here — whether the chosen mode accepts them is decided by the
 * capability validator (D-014 能力矩阵), never silently dropped.
 */
export function appendPickerSelection(
  selections: readonly PickerSelection[],
  asset: Pick<AssetPickerItem, "id" | "mediaType">,
  role: GenerationInputRole,
): PickerSelection[] {
  const key = pickerSelectionKey(asset.id, role);
  if (
    selections.some(
      (selection) => pickerSelectionKey(selection.mediaVersionId, selection.role) === key,
    )
  ) {
    return renumber([...selections]);
  }
  return renumber([
    ...selections,
    {
      mediaVersionId: asset.id,
      role,
      ordinal: selections.length,
      label: asset.mediaType,
      frozenHash: `client-pending:${asset.id}`,
    },
  ]);
}

/** Removes one reference by identity key and renumbers the survivors. */
export function removePickerSelection(
  selections: readonly PickerSelection[],
  key: string,
): PickerSelection[] {
  return renumber(
    selections.filter(
      (selection) => pickerSelectionKey(selection.mediaVersionId, selection.role) !== key,
    ),
  );
}

/**
 * Concatenates one cursor page into the accumulated list, dropping ids that
 * are already present so a stale/racing page response can never duplicate a
 * card (same race contract as the session rail pagination).
 */
export function mergeAssetPage<T extends { id: string }>(
  current: readonly T[],
  page: readonly T[],
): T[] {
  const seen = new Set(current.map((item) => item.id));
  const merged: T[] = [...current];
  for (const item of page) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/** Keys of the recipe inputs the picker marks as "already added". */
export function pickerSelectionsFromRecipe(
  inputs: readonly PickerSelection[],
): ReadonlySet<string> {
  return new Set(inputs.map((input) => pickerSelectionKey(input.mediaVersionId, input.role)));
}
