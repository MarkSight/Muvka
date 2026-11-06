/**
 * 模型引用到连接的归属解析。
 *
 * 数据通道：调用方（如 `/api/status/connections`）把已按用户折叠过层级的 `configs` 和可见定义传进来，
 * 本模块只做选择，不查库、不发请求。
 * 边界：状态灯的探测、缓存与陈旧刷新在 `healthCache.ts`。
 * 不变量：解析只在已启用的连接里选，且只选提供目标 kind 的定义。
 */
import type { ProviderConfig, ProviderDef } from "@muvka/shared";

/** 状态灯要显示的模型类型（不含 agent，agent 用 text）。 */
export type ConnectionModelKind = "text" | "image" | "video" | "tts" | "transcription";

/**
 * 把一条模型引用落到「哪条已启用连接提供它」，用于状态灯的 provider 归属。
 *
 * 命中顺序：引用带 providerId 且该定义确实提供这类模型 → 按模型名在已启用连接里找
 * （定义里声明过或连接自己启用的都算）→ 第一个提供该 kind 的已启用连接。都不命中返回 null。
 * 传进来的 `configs` 应已按用户做过层级折叠（个人连接 → 系统连接）。
 */
export function providerForModelRef(
  kind: ConnectionModelKind,
  modelRef: string | null | undefined,
  configs: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  const enabled = configs.filter((config) => config.enabled);
  const parsed = parseModelRef(modelRef);
  if (parsed.providerId) {
    const config = enabled.find((candidate) => candidate.providerId === parsed.providerId);
    const def = defs.find((candidate) => candidate.id === parsed.providerId);
    if (config && def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  if (parsed.modelName) {
    for (const config of enabled) {
      const def = defs.find((candidate) => candidate.id === config.providerId);
      if (!def?.models.some((model) => model.kind === kind)) continue;
      const knownModel = def.models.some(
        (model) => model.kind === kind && model.modelName === parsed.modelName,
      );
      const enabledModel = config.enabledModels.includes(parsed.modelName);
      if (knownModel || enabledModel) return { def, config };
    }
  }
  return firstEnabledProvider(kind, enabled, defs);
}

/** 按传入顺序取第一个提供该 kind 模型的已启用连接；`configs` 顺序即优先级。 */
function firstEnabledProvider(
  kind: ConnectionModelKind,
  enabled: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  for (const config of enabled) {
    const def = defs.find((candidate) => candidate.id === config.providerId);
    if (def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  return null;
}

/**
 * 拆开 `providerId::modelName`。
 *
 * 没有分隔符时整串按模型名算（旧数据只存模型名）；分隔符任一侧为空则那一侧为 null，
 * 所以 `lmstudio::` 与 `::x` 都不会被当成合法引用。
 */
function parseModelRef(modelRef: string | null | undefined): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf("::");
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + 2) || null,
  };
}
