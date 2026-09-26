import { z } from "zod";

/**
 * 章节事件编辑请求体：路由与它的测试共用这一份契约，字段含义跟 `chapterEvents` 的列对齐。
 * 多给字段不算错（非 `strict`），缺省字段在 `edit` 动作下表示该项不改。
 */
export const PatchBody = z.object({
  /** `confirm`/`reject`/`unreject` 是固定状态迁移；`edit` 保留下面显式给出的字段。 */
  action: z.enum(["confirm", "reject", "unreject", "edit"]),
  characters: z.array(z.string()).optional(),
  coreEvent: z.string().min(1).optional(),
  /** 与主线的关联强度，取值域 0–10。 */
  mainPlotRelevance: z.number().min(0).max(10).optional(),
  /** 信息密度（情节/人物/悬念），取值域 0–10。 */
  informationDensity: z.number().min(0).max(10).optional(),
  /** 预计成片时长，单位秒，非负整数。 */
  estimatedDurationSec: z.number().int().nonnegative().optional(),
  /** 情绪强度，取值域 0–10。 */
  emotionalIntensity: z.number().min(0).max(10).optional(),
  /** 改编价值，取值域 0–10（保留/合并/删去的参考）。 */
  adaptationValue: z.number().min(0).max(10).optional(),
  notes: z.string().optional(),
});

/** {@link PatchBody} 的推断类型，供命令层的 `ChapterEventPatchInput` 收口。 */
export type EventPatchInput = z.infer<typeof PatchBody>;
