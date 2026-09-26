/**
 * 反馈栈状态（zustand）：可见队列、等待队列与丢弃计数都归这里，是全站 toast 的唯一状态 owner。
 *
 * 数据通道：页面与查询层 → `notify` → `FeedbackStack` 渲染；挂载与否由 `FeedbackProvider` 维护。
 * 边界：不渲染、不发请求、不读写 `localStorage`；单条样式在 `FeedbackToast`，自动消失的计时器在展示层。
 * 不变量：
 *   1. 只有显式传了相同 `mergeKey` 才合并——文案相同但没给键的两条各自成条；合并会 `count + 1`
 *      并按当前时间重算 `dismissAt`。
 *   2. 容量：可见 5 条、等待 20 条；再溢出就丢弃并累加 `droppedCount`，不抛错、不阻塞调用方。
 *   3. 可见位空出时按 FIFO 从队首提升一条，`dismissAt` 用提升时刻重算，不继承原来的到期时间。
 *   4. `dismiss` 对不存在的 id 是 no-op；`error` 档没有自动消失时间，只能手动关。
 * 设计来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md` D-002/D-003/D-004；
 * 纯逻辑契约测试见 `feedbackPrimitives.test.ts`。
 */

import { create } from "zustand";
import type { FeedbackEntry, FeedbackHandle, FeedbackInput, FeedbackTone } from "./types";

/** 同时可见的条数上限；满了进等待队列。 */
export const FEEDBACK_MAX_VISIBLE = 5;
/** 等待队列上限；再超出的直接丢弃，只累加 `droppedCount`。 */
export const FEEDBACK_MAX_QUEUED = 20;
/** tone → 自动消失时间，单位 ms；`null` 表示不自动消失（错误要用户自己关）。 */
export const FEEDBACK_AUTO_DISMISS_MS: Record<FeedbackTone, number | null> = {
  success: 4000,
  info: 4000,
  warning: 6000,
  error: null,
};

/** store 的状态形状；不导出，外部只经 `useFeedbackStore` 订阅。 */
interface FeedbackState {
  visible: FeedbackEntry[];
  queued: FeedbackEntry[];
  /** 因容量被丢掉的条数，只增不减；供调试与测试观察降级是否发生。 */
  droppedCount: number;
  /** 由 `FeedbackProvider` 维护；`useFeedback` 用它判断是否已挂载。 */
  mounted: boolean;
  notify: (input: FeedbackInput) => FeedbackHandle;
  dismiss: (id: string) => void;
  setMounted: (mounted: boolean) => void;
  reset: () => void;
}

let sequence = 0;

/** 生成浏览器内唯一的反馈 id：时间戳 + 自增序号，便于在日志里看出先后。 */
function createId() {
  sequence += 1;
  return `feedback-${Date.now()}-${sequence}`;
}

/**
 * 结构校验，非法输入抛 `TypeError`。
 *
 * 这是程序员错误（编译期本可避免），所以 fail-fast 抛出而不是降级：消息里带字段名与非法值摘要。
 * 容量溢出属于设计内的降级，不走这里，也不抛错。
 */
function validateInput(input: FeedbackInput) {
  if (!input || typeof input !== "object") {
    throw new TypeError("feedback input must be an object");
  }
  if (!Object.hasOwn(FEEDBACK_AUTO_DISMISS_MS, input.tone)) {
    throw new TypeError(`feedback tone is invalid: ${String(input.tone)}`);
  }
  if (typeof input.message !== "string" || input.message.trim() === "") {
    throw new TypeError("feedback message must be a non-empty string");
  }
  if (input.action) {
    if (!Object.hasOwn({ undo: true, view: true, retry: true, custom: true }, input.action.kind)) {
      throw new TypeError(`feedback action kind is invalid: ${String(input.action.kind)}`);
    }
    if (typeof input.action.label !== "string" || input.action.label.trim() === "") {
      throw new TypeError("feedback action label must be a non-empty string");
    }
    if (typeof input.action.onAction !== "function") {
      throw new TypeError("feedback action onAction must be a function");
    }
  }
}

/** 用输入与当前时间组装一条新 entry：`count` 从 1 起，`dismissAt` 按 tone 算。 */
function makeEntry(input: FeedbackInput, now: number): FeedbackEntry {
  const delay = FEEDBACK_AUTO_DISMISS_MS[input.tone];
  return {
    ...input,
    id: createId(),
    count: 1,
    createdAt: now,
    updatedAt: now,
    dismissAt: delay === null ? null : now + delay,
  };
}

/** 组装调用方拿到的句柄；`dismiss` 每次现取 store，避免闭包里握着旧状态。 */
function makeHandle(id: string): FeedbackHandle {
  return {
    id,
    dismiss: () => useFeedbackStore.getState().dismiss(id),
  };
}

/**
 * 反馈栈 store。
 *
 * `notify` 先校验再合并：命中同 `mergeKey` 时更新可见或等待队列里的那一条并返回它的句柄，
 * 否则新建。`setMounted` 只给 `FeedbackProvider` 调；`reset` 只给测试用——会清空队列并把
 * id 序号归零。
 */
export const useFeedbackStore = create<FeedbackState>((set) => ({
  visible: [],
  queued: [],
  droppedCount: 0,
  mounted: false,
  notify: (input) => {
    validateInput(input);
    const now = Date.now();
    let handle: FeedbackHandle | undefined;
    set((state) => {
      const existing = [...state.visible, ...state.queued].find(
        (entry) => input.mergeKey !== undefined && entry.mergeKey === input.mergeKey,
      );
      if (existing) {
        const updated: FeedbackEntry = {
          ...existing,
          count: existing.count + 1,
          updatedAt: now,
          dismissAt: autoDismissAt(existing.tone, now),
        };
        const visible = state.visible.map((entry) => (entry.id === existing.id ? updated : entry));
        const queued = state.queued.map((entry) => (entry.id === existing.id ? updated : entry));
        handle = makeHandle(existing.id);
        return { visible, queued };
      }

      const entry = makeEntry(input, now);
      handle = makeHandle(entry.id);
      if (state.visible.length < FEEDBACK_MAX_VISIBLE) {
        return { visible: [...state.visible, entry] };
      }
      if (state.queued.length < FEEDBACK_MAX_QUEUED) {
        return { queued: [...state.queued, entry] };
      }
      return { droppedCount: state.droppedCount + 1 };
    });
    if (!handle) throw new Error("feedback internal notify failed");
    return handle;
  },
  dismiss: (id) =>
    set((state) => {
      const visibleIndex = state.visible.findIndex((entry) => entry.id === id);
      if (visibleIndex >= 0) {
        const visible = state.visible.filter((entry) => entry.id !== id);
        const [next, ...queued] = state.queued;
        if (!next) return { visible };
        const now = Date.now();
        const promoted: FeedbackEntry = {
          ...next,
          dismissAt: autoDismissAt(next.tone, now),
          updatedAt: now,
        };
        return { visible: [...visible, promoted], queued };
      }
      if (state.queued.some((entry) => entry.id === id)) {
        return { queued: state.queued.filter((entry) => entry.id !== id) };
      }
      return state;
    }),
  setMounted: (mounted) => set({ mounted }),
  reset: () => {
    sequence = 0;
    set({ visible: [], queued: [], droppedCount: 0, mounted: false });
  },
}));

/** 按 tone 算到期时间，单位 ms；`null` 表示这条不会自动消失。 */
function autoDismissAt(tone: FeedbackTone, now: number) {
  const delay = FEEDBACK_AUTO_DISMISS_MS[tone];
  return delay === null ? null : now + delay;
}
