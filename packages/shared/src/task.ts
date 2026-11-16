/** 所有异步生成、提取与导出作业共用的持久化任务契约。 */
import { z } from "zod";
import { TaskState, TaskType } from "./enums.js";

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 统一异步任务记录；`relatedObject` 为 null 表示任务不绑定单个业务对象。
 */
export const TaskSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: TaskType,
  /** 任务关联对象；null 表示没有单一目标对象。 */
  relatedObject: z
    .object({
      kind: z.string(),
      id: z.string(),
    })
    .nullable()
    .default(null),
  /** 解析出的模型标识；null 表示该任务不调模型或还没解析到。 */
  model: z.string().nullable().default(null),
  description: z.string().default(""),
  state: TaskState.default("pending"),
  /** 开始执行时间，Unix 毫秒；null 表示还没开始。 */
  startTime: z.number().nullable().default(null),
  /** 结束时间，Unix 毫秒；null 表示还没结束（运行中或未开始）。 */
  endTime: z.number().nullable().default(null),
  /** 失败原因；null 表示没有失败记录（不代表任务成功）。 */
  failureReason: z.string().nullable().default(null),
  /** 已重试次数，从 0 开始。 */
  retryCount: z.number().int().nonnegative().default(0),
  /** 允许的重试上限；默认 2 次。 */
  maxRetries: z.number().int().nonnegative().default(2),
  /** worker 执行任务所需的类型化外输入；具体结构由任务类型决定。 */
  payload: z.record(z.string(), z.unknown()).prefault({}),
  /** 入队时间，Unix 毫秒。 */
  createdAt: z.number(),
});
/** 通过 `TaskSchema` 校验后的统一任务记录。 */
export type Task = z.infer<typeof TaskSchema>;
