/**
 * 工作流导航的共享契约：导航锚点、每集轨道模式、确定性待办聚合与命令面板搜索结果。
 *
 * 数据通道：`useWorkflowAnchor` 与 `WorkflowTodoPanel` → `/api/projects/[projectId]/workflow/session`
 * 与 `/workflow` → 服务端 `apps/web/src/lib/server/workflowGuide.ts`（落在 `settings` 表）。
 * 待办与搜索的**计算**都在服务端，本模块只声明形状与限额，不查库。
 *
 * 不变量：
 *   1. `WORKFLOW_TODO_KINDS` 的元素个数与 `WorkflowTodoResult.kinds` 的定长校验绑定，增删待办类型要同时改两处；
 *   2. 所有字段都有 default，且服务端读到不合法会话时回退为空会话而不是报错（`readWorkflowSession`）。
 */
import { z } from "zod";

/**
 * 持久化锚点载荷的版本号，写入时总是写当前值。
 * 版本不符会让整份锚点解析失败，服务端按空会话处理（丢弃而不是迁移旧锚点）。
 */
export const WORKFLOW_ANCHOR_VERSION = 1 as const;

/**
 * 锚点与搜索能指向的对象类型全集；每项对应一张业务表（章节、分集、分镜、视频轨、资产、任务）。
 */
export const WORKFLOW_ANCHOR_OBJECT_KINDS = [
  "chapter",
  "script_episode",
  "storyboard",
  "video_track",
  "asset",
  "task",
] as const;

/** 经 `WORKFLOW_ANCHOR_OBJECT_KINDS` 校验的对象类型。 */
export const WorkflowAnchorObjectKindSchema = z.enum(WORKFLOW_ANCHOR_OBJECT_KINDS);
/** 可被工作流导航定位的对象类型。 */
export type WorkflowAnchorObjectKind = z.infer<typeof WorkflowAnchorObjectKindSchema>;

/**
 * 稳定的阶段 ID，取值是 key 而不是本地化标签。
 * 允许内置阶段名（`workflowStage.ts`）与场景派生节点 `scn:<nodeId>` 两种形态。
 */
export const WorkflowAnchorStageIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9:_-]*$/);
/** 经 `WorkflowAnchorStageIdSchema` 校验的阶段 ID。 */
export type WorkflowAnchorStageId = z.infer<typeof WorkflowAnchorStageIdSchema>;

const WorkflowObjectIdSchema = z.string().trim().min(1).max(200);
/** 子页签标识；校验上限 200 后统一截到 64 字符，超长的旧值只保留前 64 位。 */
const WorkflowSubTabSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9:_-]*$/)
  .transform((value) => value.slice(0, 64));

/** 导航锚点：记录用户停在哪个阶段的哪个对象、哪个子页签以及滚动位置。 */
export const WorkflowAnchorSchema = z.object({
  /** 载荷版本；与 `WORKFLOW_ANCHOR_VERSION` 不符时整份锚点作废。 */
  version: z.literal(WORKFLOW_ANCHOR_VERSION).default(WORKFLOW_ANCHOR_VERSION),
  stageId: WorkflowAnchorStageIdSchema,
  /** 锚点所属分集；跨集导航返回时用它定位回原来那一集。 */
  episodeId: WorkflowObjectIdSchema.optional(),
  objectKind: WorkflowAnchorObjectKindSchema,
  objectId: WorkflowObjectIdSchema,
  /** 阶段内的子页签键；缺省表示停在默认页签。 */
  subTab: WorkflowSubTabSchema.optional(),
  /** 滚动位置，单位 px；负数在解析时夹到 0。 */
  scrollTop: z
    .number()
    .finite()
    .transform((value) => Math.max(0, value))
    .default(0),
  /** 客户端写入时间，epoch 毫秒；服务端用它丢弃比已存锚点更旧的写入（防抖写乱序）。 */
  updatedAt: z.number().int().nonnegative().default(0),
});
/** 经 `WorkflowAnchorSchema` 校验的导航锚点。 */
export type WorkflowAnchor = z.infer<typeof WorkflowAnchorSchema>;

/** 每集的轨道模式：`full` 走完整流程，`fast` 走快捷流程。 */
export const WorkflowTrackModeSchema = z.enum(["full", "fast"]);
/** 快捷流程模式下服务端会把该集缺分镜这类待办标记为 suppressed，而不是计为待办。 */
export type WorkflowTrackMode = z.infer<typeof WorkflowTrackModeSchema>;

/** 项目级工作流会话：一个导航锚点加每集轨道模式。 */
export const WorkflowSessionSchema = z.object({
  /** null 表示该项目还没有保存过锚点。 */
  anchor: WorkflowAnchorSchema.nullable().default(null),
  /** 键是分集 ID；缺键按 `full` 处理。 */
  trackModeByEpisode: z.record(z.string(), WorkflowTrackModeSchema).prefault({}),
});
/** 经 `WorkflowSessionSchema` 校验的工作流会话。 */
export type WorkflowSession = z.infer<typeof WorkflowSessionSchema>;

/**
 * 七类确定性待办，按「先失败、后缺失」的语义分组。
 * 个数与 `WorkflowTodoResult.kinds` 的定长校验绑定；面板会按自己的优先级重排，不依赖这里的数组顺序。
 */
export const WORKFLOW_TODO_KINDS = [
  "chapter_events_missing",
  "script_episode_storyboards_missing",
  "storyboard_image_missing",
  "storyboard_generation_failed",
  "video_track_candidate_missing",
  "video_track_generation_failed",
  "script_episodes_missing",
] as const;

/** 经 `WORKFLOW_TODO_KINDS` 校验的待办类型。 */
export const WorkflowTodoKindSchema = z.enum(WORKFLOW_TODO_KINDS);
/** 待办类型。 */
export type WorkflowTodoKind = z.infer<typeof WorkflowTodoKindSchema>;

/** 单类待办随 `count` 一起回传的样本上限（条）；超出部分只体现在 `count` 里，面板也只展示前 5 条。 */
export const WORKFLOW_TODO_SAMPLE_LIMIT = 20 as const;

/** 一条待办样本：点进去落在哪个路由、显示什么标签。 */
export const WorkflowTodoSampleSchema = z.object({
  id: WorkflowObjectIdSchema,
  /** 由服务端拼好的路由模板（`/p/:projectId/...`），前端替换 projectId 后跳转。 */
  route: z.string().trim().min(1).max(500),
  /**
   * 人类可读标签，如 `EP3`、`#2 章节标题`；缺省时前端退回显示 `id`。
   */
  label: z.string().trim().min(1).max(200).optional(),
});
/** 经 `WorkflowTodoSampleSchema` 校验的待办样本。 */
export type WorkflowTodoSample = z.infer<typeof WorkflowTodoSampleSchema>;

/** 一类待办的数量与样本，附带被快捷流程隐藏的部分。 */
export const WorkflowTodoItemSchema = z.object({
  kind: WorkflowTodoKindSchema,
  /** 该类待办的完整数量，可能大于 `sample.length`。 */
  count: z.number().int().nonnegative().default(0),
  sample: z.array(WorkflowTodoSampleSchema).max(WORKFLOW_TODO_SAMPLE_LIMIT).default([]),
  /** 是否有条目因该集处于 `fast` 模式而被隐藏。 */
  suppressedByTrackMode: z.boolean().default(false),
  /** 被隐藏的条数；`count - suppressedCount` 才是当前可见的待办数。 */
  suppressedCount: z.number().int().nonnegative().default(0),
  /** 待办的来源目标名；当前服务端不产出该字段，界面也不读取，预留给按目标分组的提示。 */
  sourceGoal: z.string().trim().min(1).max(120).optional(),
});
/** 经 `WorkflowTodoItemSchema` 校验的待办项。 */
export type WorkflowTodoItem = z.infer<typeof WorkflowTodoItemSchema>;

/** 一次待办聚合的结果：定长的七类待办加整体阶段判定。 */
export const WorkflowTodoResultSchema = z.object({
  /** 定长 `WORKFLOW_TODO_KINDS.length` 项，服务端按同一顺序每类产出一次（schema 只校验长度）。 */
  kinds: z.array(WorkflowTodoItemSchema).length(WORKFLOW_TODO_KINDS.length),
  /**
   * 项目的整体阶段：
   * - `not_started`：空项目（没有章节、分集、分镜和轨），界面要给创建/导入入口，而不是「全部完成」；
   * - `no_pending`：有内容，当前没有可见待办，但有被快捷流程隐藏的条目，不算完成；
   * - `completed`：确实没有待办也没有被隐藏的条目；
   * - `in_progress`：还有可见待办。默认值供旧持久化读取方使用。
   */
  stage: z.enum(["not_started", "in_progress", "no_pending", "completed"]).default("in_progress"),
});
/** 经 `WorkflowTodoResultSchema` 校验的待办结果。 */
export type WorkflowTodoResult = z.infer<typeof WorkflowTodoResultSchema>;

/** 每类对象的搜索结果条数上限；超出时只置 `truncated`，不继续回传。 */
export const WORKFLOW_SEARCH_GROUP_LIMIT = 20 as const;

/** 一条搜索命中项。 */
export const WorkflowSearchItemSchema = z.object({
  id: WorkflowObjectIdSchema,
  /** 与待办样本相同的路由模板，由前端替换 projectId。 */
  route: z.string().trim().min(1).max(500),
  title: z.string().default(""),
  subtitle: z.string().default(""),
  /** 最近更新时间，epoch 毫秒；服务端按它倒序排序，缺省按 0 排在最后。 */
  updatedAt: z.number().int().nonnegative().optional(),
});
/** 经 `WorkflowSearchItemSchema` 校验的搜索命中项。 */
export type WorkflowSearchItem = z.infer<typeof WorkflowSearchItemSchema>;

/** 命令面板搜索里按对象类型分组的一组结果。 */
export const WorkflowSearchResultSchema = z.object({
  kind: WorkflowAnchorObjectKindSchema,
  items: z.array(WorkflowSearchItemSchema).max(WORKFLOW_SEARCH_GROUP_LIMIT).default([]),
  /** 命中的条数超过上限、`items` 已被截断。 */
  truncated: z.boolean().default(false),
});
/** 经 `WorkflowSearchResultSchema` 校验的一组搜索结果。 */
export type WorkflowSearchResult = z.infer<typeof WorkflowSearchResultSchema>;

/** 命令面板搜索的完整结果：每个对象类型一组，没有命中的类型不会出现。 */
export const WorkflowSearchResultsSchema = z.array(WorkflowSearchResultSchema);
/** 按对象类型分组的搜索结果的数组。 */
export type WorkflowSearchResults = z.infer<typeof WorkflowSearchResultsSchema>;

/** 危险操作确认弹窗的描述符；只放 i18n key，不放文案本身。 */
export const ConfirmationDescriptorSchema = z.object({
  /** 弹窗标题的 i18n key；查不到时界面直接显示 key 本身。 */
  titleKey: z.string().trim().min(1).max(160),
  /** 正文的 i18n key，可含 `{name}` 形式的占位符。 */
  messageKey: z.string().trim().min(1).max(160),
  /** `messageKey` 里 `{name}` 占位符的取值，字符串或有限数字。 */
  messageParams: z.record(z.string(), z.union([z.string(), z.number().finite()])).optional(),
  /** 确认按钮文案的 i18n key；缺省时用对话框的通用确认文案。 */
  confirmLabelKey: z.string().trim().min(1).max(160).optional(),
  /** 是否标记为危险操作，由对话框决定按钮样式与默认焦点。 */
  destructive: z.boolean().default(false),
});
/** 经 `ConfirmationDescriptorSchema` 校验的确认描述符。 */
export type ConfirmationDescriptor = z.infer<typeof ConfirmationDescriptorSchema>;
