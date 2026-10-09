/**
 * 制作页图像 / 视频模型选择存储：把页头选中的模型 ref 按项目存在 localStorage，切页签、刷新后
 * 选择不丢。图像与视频分开存键，互不覆盖。
 *
 * 数据通道：`production/page.tsx` 的 `ProductionPageBody` 是选择状态 owner，读写在挂载 / 选择时
 * 调用本模块；各面板只通过 props 消费 ref。值是裸模型 ref（`providerId::modelName` 或 comfyui
 * 工作流引用），编解码口径归 `settings/modelPickerState.ts`，本模块只管存取不解释内容。
 *
 * 边界：本模块不持有模块级可变状态；每次调用都按传入的 `storage` 读写。选择是 viewer 自己的
 * 方便，不是事实来源：不写库、不进任何 API，换浏览器 / 换机器不同步；服务端每次生成都按
 * 请求里的显式 ref 重新解析（provider-and-model-connections.md §3，只有全局一层解析链）。
 *
 * 不变量：
 *   1. image / video 各用一个按项目隔离的键，项目间互不可见、两类选择互不覆盖。
 *   2. 读到空串、非字符串或存储不可用时一律返回 null（当作未选择），不抛错。
 *   3. 保存 null 删除整个键（不留空串），选择 null 与从未选择同义。
 */

/** 图像模型 localStorage 键前缀；末尾的 `v1` 是存储结构版本。 */
export const PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX = "mal.production.imageModel.v1:";

/** 视频模型 localStorage 键前缀；与图像键分开，避免两类模型互相覆盖。 */
export const PRODUCTION_VIDEO_MODEL_STORAGE_PREFIX = "mal.production.videoModel.v1:";

/** 该项目图像模型存储键的完整形态（导出供测试对账，不供调用方拼键）。 */
export function productionImageModelStorageKey(projectId: string): string {
  return `${PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX}${projectId}`;
}

/** 该项目视频模型存储键的完整形态（导出供测试对账，不供调用方拼键）。 */
export function productionVideoModelStorageKey(projectId: string): string {
  return `${PRODUCTION_VIDEO_MODEL_STORAGE_PREFIX}${projectId}`;
}

/** 按 key 读取裸 ref；坏数据和 storage 不可用都按未选择处理。 */
function readStoredModel(storage: Storage | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return typeof raw === "string" && raw.trim() !== "" ? raw : null;
  } catch {
    return null;
  }
}

/** 按 key 保存裸 ref；null 删除键，配额满 / 隐私模式抛错时静默放弃。 */
function saveStoredModel(storage: Storage | undefined, key: string, modelRef: string | null): void {
  if (!storage) return;
  try {
    if (modelRef === null) storage.removeItem(key);
    else storage.setItem(key, modelRef);
  } catch {
    // 配额满或隐私模式：这轮选择不落盘。
  }
}

/** 读该项目的图像模型选择；null 表示未选或没有可用选择。 */
export function readProductionImageModel(
  storage: Storage | undefined,
  projectId: string,
): string | null {
  return readStoredModel(storage, productionImageModelStorageKey(projectId));
}

/** 保存该项目的图像模型选择；null 删除键。 */
export function saveProductionImageModel(
  storage: Storage | undefined,
  projectId: string,
  modelRef: string | null,
): void {
  saveStoredModel(storage, productionImageModelStorageKey(projectId), modelRef);
}

/** 读该项目的视频模型选择；null 表示未选或没有可用选择。 */
export function readProductionVideoModel(
  storage: Storage | undefined,
  projectId: string,
): string | null {
  return readStoredModel(storage, productionVideoModelStorageKey(projectId));
}

/** 保存该项目的视频模型选择；null 删除键。 */
export function saveProductionVideoModel(
  storage: Storage | undefined,
  projectId: string,
  modelRef: string | null,
): void {
  saveStoredModel(storage, productionVideoModelStorageKey(projectId), modelRef);
}
