/**
 * 资产卡处理动作的传输层：把「保存提示词 + 派发生成」拼成两次接口调用，不含 React 与 UI 状态。
 *
 * 数据通道：`AssetCardProcessing` → 本模块 → assets 的 PATCH 路由与 generate 的 POST 路由。
 * 边界：缓存失效、按钮禁用与错误展示归调用方；本模块不读查询、不弹提示。
 */

/**
 * 注入的请求函数，形状对齐 `lib/api` 的 `api`；抽出来是为了让调用方按需传入替身。
 */
export type AssetProcessingRequest = (
  path: string,
  options: { method: "PATCH" | "POST"; json: Record<string, unknown> },
) => Promise<unknown>;

/** 两种输入形态：带手改提示词（先保存再派发），或不带提示词只派发。 */
export type AssetProcessingInput =
  /** 用户手动编辑并保存：先 PATCH 原样写入键入的文本，再以该文本派发，不让标准服务改写用户刚输入的内容。 */
  | { prompt: string; promptMode: "reuse" }
  /** 没有手改：首次「生成图片」直接用现有提示词（`reuse`）；「重新生成」先走标准服务重写提示词再派发
   * （`regenerate`）。见 docs/designs/2026-09-05-提示词生成与媒体生成原子化.md。 */
  | { prompt?: undefined; promptMode: "reuse" | "regenerate" };

/**
 * 处理一张资产卡：有手改提示词就先 PATCH 保存，然后 POST 派发生成任务。
 *
 * `model` 是调用方面板选中的显式图像模型 ref（`providerId::modelName` 或 comfyui 工作流引用）；
 * 传入时写进 POST body，缺省 / null 不带该字段，服务端按默认解析链选模型
 * （docs/designs/2026-10-09-资产清单图片模型选择.md D-003）。
 * 顺序固定且不合并：PATCH 失败即抛出，不再派发（避免用旧提示词生成出用户不想要的结果）。
 * 没有幂等键——重复调用会产生新的生成请求，去重由按钮禁用与服务端任务归口负责。
 */
export async function runAssetCardProcessing(
  request: AssetProcessingRequest,
  projectId: string,
  assetId: string,
  input: AssetProcessingInput = { promptMode: "reuse" },
  model?: string | null,
) {
  if (input.prompt !== undefined) {
    await request(`/api/projects/${projectId}/assets/${assetId}`, {
      method: "PATCH",
      json: { prompt: input.prompt },
    });
  }
  await request(`/api/projects/${projectId}/assets/generate`, {
    method: "POST",
    json: { assetIds: [assetId], promptMode: input.promptMode, ...(model ? { model } : {}) },
  });
}

/**
 * 资产卡失败块的取值：失败态且没有任务在跑才显示；原因去掉首尾空白，空串当作没有原因。
 *
 * 失败态以 `generationState === "failed"` 为准；`errorReason` 可能在状态回到别的值后残留，
 * 此时不显示（避免旧失败压住新一轮生成）。返回 null 表示不显示失败块。
 * `hasAdoptedResult`：行上已有采纳结果（生成图或结果媒体路径非空）时，最新一次重生成失败只是附加提示，
 * 不得把卡片当作整体失败遮住原图；没有任何成功结果时才是完整失败块。
 */
export function assetFailureView(
  asset: {
    generationState?: string;
    errorReason?: string | null;
    generatedImagePath?: string | null;
    filePath?: string | null;
  },
  active: boolean,
): { reason: string | null; hasAdoptedResult: boolean } | null {
  if (active || asset.generationState !== "failed") return null;
  const reason = asset.errorReason?.trim();
  return {
    reason: reason ? reason : null,
    hasAdoptedResult: Boolean(asset.generatedImagePath || asset.filePath),
  };
}
