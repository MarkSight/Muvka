/**
 * Provider 注册表：内存里持有各 provider 的定义与配置，供上层按 kind 枚举可用模型。
 *
 * 定义是纯数据，写入前先过 `ProviderDefSchema` 校验——新增 provider 永远不会执行代码；
 * 行为只在 `transport` 枚举里选择，实现全部留在本包内（沙箱边界）。
 * 配置只能写给已注册的 provider：id 拼错在写入时就抛错，而不是等到发请求才发现。
 */

import {
  type ModelDef,
  type ModelKind,
  type ProviderConfig,
  type ProviderDef,
  ProviderDefSchema,
} from "@markartland/shared";

/**
 * provider 定义与配置的内存注册表。
 *
 * 定位是进程内的单一目录：定义来自 `BUILTIN_PROVIDERS` 或 `ProviderDefSchema` 放行的纯数据，
 * 配置来自设置页。类本身不加锁，调用方在启动/保存时单线程写入。
 */
export class ProviderRegistry {
  private defs = new Map<string, ProviderDef>();
  private configs = new Map<string, ProviderConfig>();

  /** 校验并登记一个定义，同 id 覆盖旧值；返回校验后的定义，校验失败抛 zod 错误。 */
  registerDef(raw: unknown): ProviderDef {
    const def = ProviderDefSchema.parse(raw);
    this.defs.set(def.id, def);
    return def;
  }

  /** 写入配置；provider 未注册时抛错，不做隐式注册。 */
  setConfig(config: ProviderConfig): void {
    if (!this.defs.has(config.providerId)) {
      throw new Error(`Unknown provider: ${config.providerId}`);
    }
    this.configs.set(config.providerId, config);
  }

  getDef(providerId: string): ProviderDef | undefined {
    return this.defs.get(providerId);
  }

  getConfig(providerId: string): ProviderConfig | undefined {
    return this.configs.get(providerId);
  }

  /** 已注册的全部定义，按注册顺序。 */
  allDefs(): ProviderDef[] {
    return [...this.defs.values()];
  }

  /**
   * 枚举某一类（text/image/video/audio）模型：只取已启用 provider 下已启用的模型。
   *
   * `config.enabledModels` 为空数组表示该 provider 全部模型都开，非空则只放行列出的 `modelName`。
   * 返回顺序按 provider 注册顺序、provider 内按定义顺序，调用方渲染列表时顺序稳定。
   */
  enabledModels(kind: ModelKind): { providerId: string; model: ModelDef }[] {
    const out: { providerId: string; model: ModelDef }[] = [];
    for (const def of this.defs.values()) {
      const config = this.configs.get(def.id);
      if (!config?.enabled) continue;
      for (const model of def.models) {
        if (model.kind !== kind) continue;
        if (config.enabledModels.length > 0 && !config.enabledModels.includes(model.modelName)) {
          continue;
        }
        out.push({ providerId: def.id, model });
      }
    }
    return out;
  }

  /**
   * 检查必填输入是否都已填写，供设置页在保存前提示。
   * provider 未注册或未配置时 `ok` 为 false 且 `missing` 里是 `config`——这个 `config` 表示注册/配置状态，
   * 不是某个输入的 key。输入值为空串按未填写处理。
   */
  validateConfig(providerId: string): { ok: boolean; missing: string[] } {
    const def = this.defs.get(providerId);
    const config = this.configs.get(providerId);
    if (!def || !config) return { ok: false, missing: ["config"] };
    const missing = def.inputs
      .filter((i) => i.required && !config.inputValues[i.key])
      .map((i) => i.key);
    return { ok: missing.length === 0, missing };
  }
}
