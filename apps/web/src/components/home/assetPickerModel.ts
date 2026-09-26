/**
 * 资产选择器的纯逻辑层（首页会话式生成与项目选择 D-008/D-014/C-007, T-E06-F06-036）：URL 构造、
 * 角色推断、追加去重、序号重排与游标分页合并。
 *
 * 数据通道：`GET /api/creation/assets`（C-007，40/页）→ Shell 的 react-query → 组件的 props；
 * 本模块不发请求、不持有状态，Shell 是唯一的取数与状态 owner（D-012）。
 * 边界：不选 provider、不做能力判定——某个角色能不能用到当前模式上，由 composer 的能力校验决定
 * （D-014 能力矩阵），这里只负责把参考放上去。
 * 不变量：
 *   1. 参考的身份是 `媒体版本 ID:角色`（同版本同角色算一条），追加时按它去重，移除时按它定位；
 *   2. 序号在每次增删后重排为 0..n-1，与展示顺序一致；
 *   3. 分页合并按 `id` 去重，过期或竞态的响应不会多出一张卡。
 */

import type { ComposerReferenceOption } from "@/components/generation/creationComposerModel";
import type { GenerationInputRole } from "@markartland/shared";

/**
 * 选择器的页签：只留两份资产列表（私有资产 / 项目资产）。
 *
 * 上传入口移到了输入框的 chips，本会话产物在时间线里（2026-09-25 调整）。
 */
export type AssetPickerTab = "private" | "project";

/** 选择器需要的 `GET /api/creation/assets` DTO 字段（C-007）；尺寸与时长可为 null。 */
export interface AssetPickerItem {
  id: string;
  mediaKind: string;
  mediaType: string;
  /** 文件字节数，单位 bytes（显示时由 `formatByteLength` 换算）。 */
  byteLength: number;
  /** 像素宽；未知（如纯音频）为 null。 */
  width: number | null;
  /** 像素高；未知为 null。 */
  height: number | null;
  /** 时长，单位 ms；图片与未知时为 null。 */
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  /** 版本创建时间，epoch ms（`formatVersionDate` 按 UTC 取日期）。 */
  createdAt: number;
  sourceKind: string | null;
  /** 上传时的原始文件名；生成产物为 null（调用方用 `mediaType` 兜底显示）。 */
  displayName: string | null;
}

/** 项目页签需要的项目行字段（D-014 先选有权项目）。 */
export interface PickerProject {
  id: string;
  name: string;
}

/** C-007 列表的默认页大小 40；默认值在服务端（上限 100，见 `app/api/creation/assets/route.ts` 的 `limit`）。 */
export const ASSET_PICKER_PAGE_SIZE = 40;

/**
 * 拼 `GET /api/creation/assets` 的 URL。参数缺失时返回 null（`project` 页签要 `projectId`），
 * 调用方据此不发一个注定 400 的请求。
 */
export function pickerAssetsUrl(
  tab: AssetPickerTab,
  options: {
    projectId?: string | null;
    cursor?: string | null;
    limit?: number;
  } = {},
): string | null {
  const projectId = options.projectId?.trim();
  if (tab === "project" && !projectId) return null;
  const params = new URLSearchParams();
  params.set("tab", tab);
  if (tab === "project" && projectId) params.set("projectId", projectId);
  params.set("limit", String(options.limit ?? ASSET_PICKER_PAGE_SIZE));
  if (options.cursor) params.set("cursor", options.cursor);
  return `/api/creation/assets?${params.toString()}`;
}

/**
 * D-014 的角色推断：按媒体种类给默认角色。认不出的种类退到通用图片参考而不是抛错——角色在加进草稿后
 * 还会由 composer 按创作路线重映射（`remapInputsForMode`）。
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

/** D-014/D-016 里用户可选的六个角色（顺序即下拉展示顺序）。 */
export const PICKER_ROLE_OPTIONS: readonly GenerationInputRole[] = [
  "reference_image",
  "reference_video",
  "reference_audio",
  "first_frame",
  "last_frame",
  "edit_target",
];

/** 下拉选项：推断出的角色排第一，其余六个角色保持 `PICKER_ROLE_OPTIONS` 的顺序。 */
export function roleOptionsForAsset(mediaKind: string): GenerationInputRole[] {
  const inferred = inferReferenceRole(mediaKind);
  return [inferred, ...PICKER_ROLE_OPTIONS.filter((role) => role !== inferred)];
}

/**
 * 参考的身份键：同版本同角色算一条（D-014 同版本同角色去重）。与 composer 的 `referenceInputKey`
 * 同口径，两处必须一起改。
 */
export function pickerSelectionKey(mediaVersionId: string, role: GenerationInputRole): string {
  return `${mediaVersionId}:${role}`;
}

/**
 * 选择器追加的参考形状（D-016 `GenerationRecipeInput`）。`frozenHash` 是客户端占位符——提交时由服务端
 * 用版本行真实的 sha256 覆盖（D-024 服务端裁决），客户端给的值伪造不了冻结。
 */
export interface PickerSelection {
  mediaVersionId: string;
  role: GenerationInputRole;
  ordinal: number;
  /** 展示名，取 DTO 的 `mediaType`。 */
  label?: string;
  frozenHash: string;
}

/**
 * Maps a `GET /api/creation/assets` row onto the composer's `@` menu / picker
 * projection. Kept in this module so the shell never hand-rolls the field
 * mapping at each of its two call sites.
 *
 * `displayName` falls back to the label when the stored version has no
 * original file name (generated outputs), and the media type is derived from
 * `mediaKind` when the server row carries an empty string — the composer
 * renders `displayName ?? mediaType`, so an empty pair would print a blank row.
 */
export function toComposerReferenceOption(asset: {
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
  displayName?: string | null;
  label?: string | null;
}): ComposerReferenceOption {
  const displayName = asset.displayName?.trim() || asset.label?.trim() || null;
  return {
    id: asset.id,
    mediaKind: asset.mediaKind,
    mediaType: asset.mediaType?.trim() || defaultMediaTypeForKind(asset.mediaKind),
    byteLength: asset.byteLength,
    width: asset.width,
    height: asset.height,
    durationMs: asset.durationMs,
    fps: asset.fps,
    hasAudioTrack: asset.hasAudioTrack,
    createdAt: asset.createdAt,
    sourceKind: asset.sourceKind,
    displayName,
  };
}

/** Fallback mime for a version row whose `mediaType` came back empty. */
function defaultMediaTypeForKind(mediaKind: string): string {
  switch (mediaKind) {
    case "video":
      return "video/mp4";
    case "audio":
      return "audio/mpeg";
    default:
      return "image/png";
  }
}

/** 把序号重排为 0..n-1，保持传入顺序；已是目标值的对象不重建。 */
function renumber(selections: readonly PickerSelection[]): PickerSelection[] {
  return selections.map((selection, index) =>
    selection.ordinal === index ? selection : { ...selection, ordinal: index },
  );
}

/**
 * 以 `role` 追加一个资产；同版本同角色已存在时只是重排后原样返回（幂等，不报错）。同一版本换角色允许
 * 并存——选中的模式接不接受由能力校验判定（D-014 能力矩阵），不在这里静默丢掉。
 */
export function appendPickerSelection(
  selections: readonly PickerSelection[],
  asset: Pick<AssetPickerItem, "id" | "mediaType"> & { label?: string },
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
  // 上传的资产用文件名当 label（20260925：参考缩略图与 @ 提及要显示它）；配方 schema 的
  // label 上限是 160 字符（`packages/shared/src/generationRecipe.ts`），这里先截断避免提交被拒。
  const fallbackLabel = asset.mediaType;
  const trimmed = asset.label?.trim() ? asset.label.trim() : "";
  return renumber([
    ...selections,
    {
      mediaVersionId: asset.id,
      role,
      ordinal: selections.length,
      label: trimmed ? trimmed.slice(0, 160) : fallbackLabel,
      frozenHash: `client-pending:${asset.id}`,
    },
  ]);
}

/** 按身份键移除一条参考并重排序号；找不到该键时等同于原样重排。 */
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
 * 把一页游标结果拼到已积累的列表上，丢掉已存在的 id，所以过期或竞态的响应不会多出一张卡
 * （与会话栏分页同一套竞态契约）。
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

/** 草稿里已有的参考身份键集合，供选择器把已加的卡标成已添加。 */
export function pickerSelectionsFromRecipe(
  inputs: readonly PickerSelection[],
): ReadonlySet<string> {
  return new Set(inputs.map((input) => pickerSelectionKey(input.mediaVersionId, input.role)));
}
