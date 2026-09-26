/**
 * 反馈与播报的公共类型：输入、存储条目、句柄与播报档位。
 *
 * 边界：只有类型声明，没有运行时代码——状态在 `feedbackStore.ts` / `statusAnnouncerStore.ts`，
 * 撤销命令在 `undoRegistry.ts`。
 * 不变量：`FeedbackInput` 是调用方与 store 之间的契约——`mergeKey` 只有显式给出才合并，
 * `message` 必须是非空文案（`notify` 会校验）。
 */

/** 反馈语气档；决定自动消失时长（见 `feedbackStore.FEEDBACK_AUTO_DISMISS_MS`）。 */
export type FeedbackTone = "success" | "info" | "warning" | "error";

/** 反馈条上的动作种类；`undo` 对应 `undoRegistry` 里的撤销命令。 */
export type FeedbackActionKind = "undo" | "view" | "retry" | "custom";

/** 反馈条上的一个动作按钮。 */
export interface FeedbackAction {
  /** 已本地化的按钮文案，本模块只透传不渲染。 */
  label: string;
  kind: FeedbackActionKind;
  /** 点击后的业务回调；它失败由调用方自己处理，反馈栈不代管、不重试。 */
  onAction: () => void | Promise<void>;
}

/** 发起一条反馈所需的输入。 */
export interface FeedbackInput {
  tone: FeedbackTone;
  /** 已本地化的人话文案；空串或纯空白会被校验拒绝。 */
  message: string;
  /** 显式去重键：同键的重复调用合并成一条并累加 `count`；不给就每条独立。 */
  mergeKey?: string;
  action?: FeedbackAction;
}

/** 反馈栈内部保存的一条；不直接写，由 `notify` 生成。 */
export interface FeedbackEntry extends FeedbackInput {
  id: string;
  /** 被合并的次数，从 1 起。 */
  count: number;
  /** 首次入队时间，epoch ms。 */
  createdAt: number;
  /** 最近一次合并时间，epoch ms。 */
  updatedAt: number;
  /** 自动消失时刻，epoch ms；`null` 表示不自动消失。 */
  dismissAt: number | null;
}

/** `notify` 返回的句柄，用于关闭自己那一条。 */
export interface FeedbackHandle {
  id: string;
  /** 关闭这一条；对已经不存在的 id 是 no-op，重复调用安全。 */
  dismiss: () => void;
}

/** 播报档位：`polite` 排在不打断当前朗读的位置，`assertive` 立即打断（对应两个 `aria-live` region）。 */
export type AnnouncerPoliteness = "polite" | "assertive";
