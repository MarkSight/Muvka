/**
 * `read_project_state` 的确定性读契约助手：把「模型自己从原始行推断状态」换成显式、无歧义的信号，
 * 消灭一类「智能体读错项目状态」的 bug——同一件事上一轮说缺失、下一轮又说有，或者已建的分集看起来没写。
 * 逻辑保持纯函数、不碰数据库，既好测，也不会随读取层改动而漂移。
 */

/**
 * 分集行的读入形状。
 *
 * `extractState` 是素材抽取的生命周期状态，不是「剧本正文写没写」的信号：模型曾看到
 * `extractState: "idle"` 就断言「没有剧本内容」。摘要因此去掉体积大的正文，换成显式的
 * `hasContent` / `contentChars`，让「分集行存在」与「有可拍摄的剧本」不再被混为一谈。
 */
export interface EpisodeSummaryInput {
  id: string;
  episode: number;
  name: string;
  extractState: string;
  version: number;
  updatedAt: number;
  /** 完整剧本正文；只用来推导 `hasContent`，随后丢弃。 */
  content: string;
}

/** 分集摘要：不含正文，只带推导出的 `hasContent` 与 `contentChars`。 */
export interface EpisodeSummary {
  id: string;
  episode: number;
  name: string;
  /** 素材抽取的生命周期状态；与 `hasContent` 无关。 */
  extractState: string;
  version: number;
  updatedAt: number;
  /** 存在可拍摄的剧本正文时为 true；与 `extractState` 相互独立。 */
  hasContent: boolean;
  /** 正文去首尾空白后的字符数；0 表示没有正文。 */
  contentChars: number;
}

/** 把一行分集压成摘要：保留元数据，正文折算成 `hasContent` 与 `contentChars`。 */
export function summarizeEpisodeRow({ content, ...rest }: EpisodeSummaryInput): EpisodeSummary {
  const trimmed = (content ?? "").trim();
  return { ...rest, hasContent: trimmed.length > 0, contentChars: trimmed.length };
}

/** 批量版本：逐行调用 {@link summarizeEpisodeRow}，保持输入顺序。 */
export function summarizeEpisodeRows(rows: EpisodeSummaryInput[]): EpisodeSummary[] {
  return rows.map(summarizeEpisodeRow);
}

/**
 * 策略没有独立工作区：分集决策、删减策略与付费卡点都内嵌在 skeleton 里。模型读 kind=strategy
 * 拿到空结果时，返回裸 `null` 会让它宣称「改编策略缺失」，所以这里把它指向 skeleton。
 */
export const STRATEGY_EMBEDDED_NOTE =
  "改编策略不是独立工作区：分集决策、删减策略、付费卡点都内嵌在 skeleton 工作区中。" +
  "请读取 script_workspace kind=skeleton 查看，不要据此判断改编策略缺失。" +
  " (No standalone strategy workspace — the adaptation strategy is embedded in the skeleton; read kind=skeleton.)";

/**
 * 消解一次空的 kind=strategy 读取。
 *
 * `skeletonExists` 为真时返回带说明的 `{ value: null, note }`，调用方应按「没有独立策略」返回；
 * 返回 `null` 表示 skeleton 也不存在，调用方沿用原来的空结果。
 */
export function strategyFallback(skeletonExists: boolean): { value: null; note: string } | null {
  return skeletonExists ? { value: null, note: STRATEGY_EMBEDDED_NOTE } : null;
}

/**
 * 上下文裁剪用的任务行：只读状态与创建时间，不碰 `payload`。
 *
 * 背景：kind=tasks 曾返回项目的全部任务历史，每行带自己的 `payload` blob，随项目寿命无界增长。
 * 实测一个累计 66 条任务的项目单次工具结果约 207KB，同一轮里智能体读了两次，一次约 429KB 的模型调用中
 * 约 415KB 来自这对结果，是当时最大的成本项，而不是 system prompt 或某个技能注入的说明。
 * 智能体需要看全仍在飞的任务，已终结的只需要最近一段历史——更老的终结行对它下一步动作没有可操作性。
 */
export interface TaskRowForContextCap {
  state: string;
  createdAt: number;
}

/** 已终结任务在活动集合之外额外保留的最近条数；20 没有外部契约来源，是压住工具结果体积的经验上限。 */
export const TASK_CONTEXT_RECENT_TERMINAL_CAP = 20;

/**
 * 裁剪任务行：保留全部活动任务 + 最近 20 条已终结任务，按 `createdAt` 升序返回。
 *
 * 泛型只要求有 `state` 与 `createdAt`，传完整任务行也可以；输出顺序与输入顺序无关。
 */
export function capTaskRowsForAgentContext<T extends TaskRowForContextCap>(rows: T[]): T[] {
  const isActive = (row: T) => row.state === "pending" || row.state === "running";
  const active = rows.filter(isActive);
  const recentTerminal = rows
    .filter((row) => !isActive(row))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, TASK_CONTEXT_RECENT_TERMINAL_CAP);
  return [...active, ...recentTerminal].sort((a, b) => a.createdAt - b.createdAt);
}
