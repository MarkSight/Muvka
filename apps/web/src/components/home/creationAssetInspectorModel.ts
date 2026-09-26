/**
 * 资产检查器的纯逻辑（首页会话式生成与项目选择 D-008/D-015/C-008, T-E06-F08-038）：
 * 归档预览文案、目标门控、两步危险操作确认。
 *
 * 边界：这里只有纯函数，没有请求也没有状态——检查器组件保持 props 驱动的渲染器
 * （D-012：归档业务逻辑和 API 调用归父级 owner），这样归档流程可以脱离 UI 单独测。
 */

import type { AssetPickerItem } from "./assetPickerModel";

/** 检查器需要从 C-008 预览计划里读到的字段（父级请求回来的计划原样传入）。 */
export interface ArchivePreviewState {
  mediaVersionId: string;
  targetProjectId: string;
  /** 服务端为本次归档准备的目标 scope；检查器不读它，只是类型上允许父级把完整预览计划原样传入。 */
  targetScopeId?: string;
  /** `false` → 该版本已有项目归属（重复归档），只提示不再给提交按钮。 */
  newMembership: boolean;
  /** C-008 契约：恒为 true——归档是可见性关系，不复制字节。 */
  noByteCopy: boolean;
  lineageVersionIds: string[];
}

/** 该版本当前所在的 scope（membership 归属，由父级按 props 传入）。 */
export interface InspectorMembership {
  scopeKind: "private" | "project";
  label: string;
}

/** 归档计划对应的提示文案，渲染器按这组开关决定显示哪几行。 */
export interface ArchivePreviewCopy {
  /** `new` → 将新建一条归属；`existing` → 已经是项目资产。 */
  status: "new" | "existing";
  /** 是否显示「不复制字节」那一行（C-008 契约）。 */
  noByteCopy: boolean;
  /** 血缘数量行的插值数字；没有血缘时为 `null`。 */
  lineageCount: number | null;
}

/**
 * 把预览计划映射成公告文案的开关。`noByteCopy` 为 false 在 C-008 契约下不会出现；
 * 真出现了也照实声明，不把它藏起来。
 *
 * 已有的归属（`existing`）不显示字节与血缘信息：这次操作不会新增任何东西。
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

/** 只有既选中版本、又选了非空白目标项目时才能请求预览。 */
export function canRequestPreview(
  version: Pick<AssetPickerItem, "id"> | null,
  projectId: string | null,
): boolean {
  return version !== null && typeof projectId === "string" && projectId.trim() !== "";
}

/**
 * 在父级合并后的资产页里按 id 找版本（含会话 tab 的内容）；`versionId` 为空或没找到都返回 `null`。
 */
export function findAssetVersionById(
  items: readonly AssetPickerItem[],
  versionId: string | null,
): AssetPickerItem | null {
  if (!versionId) return null;
  return items.find((item) => item.id === versionId) ?? null;
}

/** 危险操作按钮的两态；`armed` 才会显示真正的确认按钮。 */
export type RemoveConfirmState = "idle" | "armed";

/** 第一次按下只把操作上膛（「移除…」→「确认移除？」），已上膛时重复按下不改变状态。 */
export function armRemoveConfirm(state: RemoveConfirmState): RemoveConfirmState {
  return state === "idle" ? "armed" : state;
}

/** 放弃（取消、切换目标或换了版本）时重置回 `idle`，不保留上膛状态。 */
export function disarmRemoveConfirm(state: RemoveConfirmState): RemoveConfirmState {
  return "idle";
}
