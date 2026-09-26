import type { ProviderDef } from "@markartland/shared";

/**
 * 返回一份把 `transport` 与 `endpoints` 折叠到指定模型上的 `ProviderDef`。
 *
 * provider 是配置单位（共享凭证），但同一 provider 下不同模态的模型可能有各自的 transport/endpoint；
 * 这一步把模型级覆盖摊平，让读 `def.transport` / `def.endpoints` 的现有 transport 代码不改一行就能路由对。
 * 模型没有声明覆盖时沿用 provider 级取值，单模态 provider 的行为因此不变。
 * 无覆盖时直接返回入参本身（不拷贝），调用方不要就地改返回值。
 */
export function specializeDefForModel(def: ProviderDef, modelName: string): ProviderDef {
  // `ProviderDef` 的类型里模型条目没有 transport/endpoints，但运行时可能带（模型级覆盖），这里按可选读取。
  const model = def.models.find((m) => m.modelName === modelName) as
    | ((typeof def.models)[number] & {
        transport?: ProviderDef["transport"];
        endpoints?: ProviderDef["endpoints"];
      })
    | undefined;
  if (!model) return def;
  const transport = model.transport ?? def.transport;
  const endpoints = model.endpoints ? { ...def.endpoints, ...model.endpoints } : def.endpoints;
  if (transport === def.transport && endpoints === def.endpoints) return def;
  return { ...def, transport, endpoints };
}
