import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";

interface DescribedTask {
  /** 任务创建时写入的英文基线描述；没有语言句柄时如实显示它。 */
  description: string;
  /** 语言中立的描述句柄与参数（`{ key, params }`）；缺省或格式不对时回落 `description`。 */
  payload?: Record<string, unknown> | null;
}

/**
 * 按当前语言解析任务的展示描述。
 *
 * 任务创建时把语言中立的句柄放进 `payload.desc`（`{ key, params }` 映射到字典模板
 * `taskDesc_${key}`）；Agent 发起的任务与更早的历史数据没有这个句柄，回落到入库时写死的描述。
 * 字典缺该 key 时同样回落，不会显示空文案。
 */
export function taskDescription(t: Dict, task: DescribedTask): string {
  const desc = task.payload?.desc;
  if (desc && typeof desc === "object" && !Array.isArray(desc)) {
    const spec = desc as { key?: unknown; params?: unknown };
    if (typeof spec.key === "string") {
      const template = (t as Record<string, string>)[`taskDesc_${spec.key}`];
      if (template) {
        const params =
          spec.params && typeof spec.params === "object" && !Array.isArray(spec.params)
            ? (spec.params as Record<string, string | number>)
            : {};
        return interpolateMessage(template, params);
      }
    }
  }
  return task.description;
}
