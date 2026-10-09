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
 * 处理一张资产卡：有手改提示词就先 PATCH 保存，然后 POST 派发生成任务，并回传 POST 的结果。
 *
 * `model` 是调用方面板选中的显式图像模型 ref（`providerId::modelName` 或 comfyui 工作流引用）；
 * 传入时写进 POST body，缺省 / null 不带该字段，服务端按默认解析链选模型
 * （docs/designs/2026-10-09-资产清单图片模型选择.md D-003）。
 * `confirmed` 为真时在 POST body 里带 `confirmed: true`——用户在连贯性确认弹框里确认过，服务端据此
 * 补确认人与理由放行准入（docs/designs/2026-10-09-连贯性确认记忆与自动修复.md D-02）。
 * 顺序固定且不合并：PATCH 失败即抛出，不再派发（避免用旧提示词生成出用户不想要的结果）。
 * 没有幂等键——重复调用会产生新的生成请求，去重由按钮禁用与服务端任务归口负责。
 */
export async function runAssetCardProcessing(
  request: AssetProcessingRequest,
  projectId: string,
  assetId: string,
  input: AssetProcessingInput = { promptMode: "reuse" },
  model?: string | null,
  confirmed = false,
) {
  if (input.prompt !== undefined) {
    await request(`/api/projects/${projectId}/assets/${assetId}`, {
      method: "PATCH",
      json: { prompt: input.prompt },
    });
  }
  return request(`/api/projects/${projectId}/assets/generate`, {
    method: "POST",
    json: {
      assetIds: [assetId],
      promptMode: input.promptMode,
      ...(model ? { model } : {}),
      ...(confirmed ? { confirmed: true } : {}),
    },
  });
}

/**
 * 「失败但有采纳结果 → 卡片按成功呈现」的展示裁决：`generationState === "failed"` 且行上已有
 * 采纳的生成图 / 结果媒体路径时返回 true，调用方把 `displayState` 折叠为 `succeeded`，
 * 失败 chip 与媒体失败遮罩都不出现；最新一次失败的详情只在任务中心呈现
 * （2026-10-09 生成失败详情收敛到任务中心 D-003）。非 failed 状态恒为 false，正常成功呈现不受影响。
 */
export function assetFailureSuppressedByAdoptedResult(asset: {
  generationState?: string;
  generatedImagePath?: string | null;
  filePath?: string | null;
}): boolean {
  return asset.generationState === "failed" && Boolean(asset.generatedImagePath || asset.filePath);
}
