/**
 * 资产清单面板的图像模型选择存储：把工具条上选中的图片模型 ref 按项目存在 localStorage，
 * 切页签、刷新后选择不丢；「恢复默认」删键回到服务端默认解析链。
 *
 * 数据通道：`production/page.tsx` 的 `EpisodeAssetsPanel`（选择状态 owner，唯一调用方）→
 * 本模块 → `localStorage`。值是裸模型 ref（`providerId::modelName` 或 comfyui 工作流引用），
 * 编解码口径归 `settings/modelPickerState.ts`，本模块只管存取不解释内容。
 *
 * 边界：本模块不持有模块级可变状态；每次调用都按传入的 `storage` 读写。选择是 viewer 自己的
 * 方便，不是事实来源：不写库、不进任何 API，换浏览器 / 换机器不同步；服务端每次生成都按
 * 请求里的显式 ref 重新解析（provider-and-model-connections.md §3，只有全局一层解析链）。
 *
 * 不变量：
 *   1. 存储键是 `${STORAGE_PREFIX}${projectId}`，一个项目一个键，项目间互不可见。
 *   2. 读到空串、非字符串或存储不可用时一律返回 null（当作未选择），不抛错。
 *   3. 保存 null 删除整个键（不留空串），选择 null 与从未选择同义。
 */

/** `localStorage` 键前缀；末尾的 `v1` 是存储结构版本，改结构时换版本号而不是原地改。 */
export const PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX = "mal.production.imageModel.v1:";

/** 该项目存储键的完整形态（导出供测试对账，不供调用方拼键）。 */
export function productionImageModelStorageKey(projectId: string): string {
  return `${PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX}${projectId}`;
}

/**
 * 读该项目的图像模型选择；`null` 表示没有可用选择（未选过、值是坏数据或 storage 不可用），
 * 不代表读写出错。`storage` 为 `undefined`（SSR 渲染）时安全返回 null。
 */
export function readProductionImageModel(
  storage: Storage | undefined,
  projectId: string,
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(productionImageModelStorageKey(projectId));
    return typeof raw === "string" && raw.trim() !== "" ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 保存该项目的图像模型选择；`null`（恢复默认）删除整个键。
 *
 * 配额满或隐私模式抛错时静默放弃：这一轮选择没落盘，面板当次生成仍会用刚选的模型，
 * 只是不会跨刷新保留。
 */
export function saveProductionImageModel(
  storage: Storage | undefined,
  projectId: string,
  modelRef: string | null,
): void {
  if (!storage) return;
  try {
    const key = productionImageModelStorageKey(projectId);
    if (modelRef === null) storage.removeItem(key);
    else storage.setItem(key, modelRef);
  } catch {
    // 配额满或隐私模式：这轮选择不落盘。
  }
}
