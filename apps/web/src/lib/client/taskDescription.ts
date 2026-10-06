import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";

interface DescribedTask {
  /** 任务创建时写入的英文基线描述；没有语言句柄时如实显示它。 */
  description: string;
  /** 语言中立的描述句柄与参数（`{ key, params }`）；缺省或格式不对时回落 `description`。 */
  payload?: Record<string, unknown> | null;
  /** 任务类型；描述为空时用它的本地化名称兜底。 */
  type?: string;
}

/**
 * 创作文档任务的 `payload.target` 到描述句柄 key 的映射。
 *
 * Agent 发起的任务没有 `payload.desc`，但 payload 里仍带 target 与 episodeNumber，
 * 据此还原「步骤 + 对象」（如「EP3 分镜表」）。
 */
const TARGET_DESC_KEY: Record<string, string> = {
  skeleton: "skeleton",
  strategy: "strategy",
  clip_plan: "clip_plan_append",
  episode_script: "episode_script",
  shooting_plan: "director_plan",
  audio_visual_plan: "audio_visual_plan",
  derived_assets: "derived_assets",
  storyboard_table: "storyboard",
};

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
  const stored = task.description.trim();
  if (stored) return task.description;
  return derivedDescription(t, task);
}

/** 描述为空（Agent 任务常见）时的兜底：先按 target 还原步骤，再退到任务类型名，绝不返回空串。 */
function derivedDescription(t: Dict, task: DescribedTask): string {
  const dict = t as Record<string, string>;
  const target = task.payload?.target;
  const key = typeof target === "string" ? TARGET_DESC_KEY[target] : undefined;
  const template = key ? dict[`taskDesc_${key}`] : undefined;
  if (template) {
    const episode = task.payload?.episodeNumber;
    const params: Record<string, number> = typeof episode === "number" ? { episode } : {};
    // 模板里还有 payload 给不出的占位符（如片段规划的 {count}）就不套用，避免把 `{count}` 原样显示
    const placeholders = Array.from(template.matchAll(/\{(\w+)\}/g), (m) => m[1] as string);
    if (placeholders.every((name) => name in params)) return interpolateMessage(template, params);
  }
  return (task.type && dict[`taskType_${task.type}`]) || task.type || "";
}
