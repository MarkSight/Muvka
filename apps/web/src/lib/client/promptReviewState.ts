/**
 * 「增强」候选流程的评审状态机：候选从生成到接受 / 丢弃之间的状态形状。
 *
 * 设计来源 `docs/designs/2026-08-12-提示词可控编辑与增强.md`：D-004 增强模式分 auto / on / off，
 * `on` 先出候选再提交、`off` 保持原有直写路径、`auto` 交给阈值判断；D-006 成功进 ready，
 * 校验或审核失败进 error，失败路径零写库；D-007 优先复用 G1 的三态确认原语，G1 未就绪时用等价的
 * 内联三按钮兜底。本模块只持有状态形状，两个载体因此渲染同一套迁移。
 */

import type { EnhanceMode } from "./generationBarState";

/** 候选流程的四个状态；`idle` 不渲染 diff，`generating`/`ready` 才挂评审界面。 */
export type ReviewStatus = "idle" | "generating" | "ready" | "error";

/** 一条候选：生成前后的文本与时间戳。 */
export interface ReviewCandidate {
  /** 生成前的字段原文；与 `after` 一起构成一次候选。 */
  before: string;
  /** 候选文本；生成中为空串。 */
  after: string;
  /**
   * 时间戳，epoch 毫秒。`beginCandidate` 与 `settleCandidate` 都会刷新它，所以 ready 态里
   * 它是落定时刻，不是开始生成的时刻。
   */
  startedAt: number;
}

/** 候选流程的完整状态；模式跟着状态走，免得载体拿错增强模式。 */
export interface PromptReviewState {
  status: ReviewStatus;
  /** null 表示当前没有候选（idle 或 error）。 */
  candidate: ReviewCandidate | null;
  /** null 表示没有错误；有值时是展示用的原因文本。 */
  error: string | null;
  /** 本次流程用的增强模式，提交与状态迁移时原样透传。 */
  enhanceMode: EnhanceMode;
}

/** 初始态：无候选、无错误，只带上当前模式。丢弃候选或切换模式后回到这里。 */
export function initialReviewState(mode: EnhanceMode): PromptReviewState {
  return {
    status: "idle",
    candidate: null,
    error: null,
    enhanceMode: mode,
  };
}

/**
 * 这次生成要不要先出候选再提交（D-004）。
 *
 * `on` 一律出，`off` 一律不出，`auto` 按当前文本长度是否达到 `autoThreshold` 决定。
 * 阈值常量归 `generationBarState`，本函数只接收它。
 */
export function shouldProduceCandidate(
  mode: EnhanceMode,
  textLength: number,
  autoThreshold: number,
): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return textLength >= autoThreshold;
}

/** 进入生成中：候选先占位（`after` 为空串），失败或成功再由后续迁移补全。 */
export function beginCandidate(before: string, mode: EnhanceMode): PromptReviewState {
  return {
    status: "generating",
    candidate: { before, after: "", startedAt: Date.now() },
    error: null,
    enhanceMode: mode,
  };
}

/** 候选文本到齐，进 ready 等用户逐段决定；`before` 由调用方回传。 */
export function settleCandidate(
  after: string,
  before: string,
  mode: EnhanceMode,
): PromptReviewState {
  return {
    status: "ready",
    candidate: { before, after, startedAt: Date.now() },
    error: null,
    enhanceMode: mode,
  };
}

/** 失败态：清掉候选只留原因，界面据此不再显示半成品 diff。 */
export function failCandidate(reason: string, mode: EnhanceMode): PromptReviewState {
  return {
    status: "error",
    candidate: null,
    error: reason,
    enhanceMode: mode,
  };
}

/** 丢弃候选（或用户切换模式）后回到初始态；不发请求，也不写库。 */
export function clearCandidate(mode: EnhanceMode): PromptReviewState {
  return initialReviewState(mode);
}

/**
 * G1 的载体契约（D-007）。
 *
 * G1 就绪时由消费组件把它传进来；没就绪时组件渲染内联三按钮兜底，props 形状相同，
 * 所以两条路走的是同一个状态机。`onAccept` 收到的是用户确认后的最终文本。
 */
export interface ReviewCarrierProps {
  status: ReviewStatus;
  before: string;
  after: string;
  onAccept: (finalText: string) => void;
  onDiscard: () => void;
}
