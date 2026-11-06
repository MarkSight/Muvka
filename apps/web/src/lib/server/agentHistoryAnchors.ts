/**
 * 历史消息锚点解析：编辑重发与会话分支要切在哪里，provider 历史与 transcript 两个域各自的下标。
 *
 * 边界：纯函数，不碰数据库。两个域的对应关系靠轮次 id——provider 用户消息带 `turnId`，
 * transcript 消息 id 能反解出轮次（`transcriptMessageTurnId`）。找不到对应关系就是「无锚点」：
 * 被压缩掉的消息与本功能上线前没有 `turnId` 的旧历史走同一条规则，不做回填
 * （docs/designs/2026-11-05-Agent排队分支与通知.md D-1007）。
 */

import type { AgentMessage } from "@muvka/agent";
import {
  type AgentTranscriptMessage,
  type AgentTranscriptSnapshot,
  transcriptMessageTurnId,
} from "./agentTranscript";

export type AnchorUnavailableReason =
  | "message_not_found"
  | "not_turn_head"
  | "compacted"
  | "unanchored"
  | "active_turn";

export type EditAnchor =
  | { ok: true; turnId: string; transcriptIndex: number; providerIndex: number }
  | { ok: false; reason: AnchorUnavailableReason };

export type BranchAnchor =
  | { ok: true; turnId: string; transcriptCut: number; providerCut: number }
  | { ok: false; reason: AnchorUnavailableReason };

/** 一条消息可用的动作；只用户首条有 `edit`，只每轮最后一条助手消息有 `branch`，其余不出现。 */
export interface MessageActions {
  edit?: true | AnchorUnavailableReason;
  branch?: true | AnchorUnavailableReason;
}

/** transcript 侧的轮次首条：用户消息、不是引导 / 未发送、id 能反解出轮次。 */
function isTranscriptTurnHead(message: AgentTranscriptMessage): boolean {
  return message.role === "user" && !message.origin && transcriptMessageTurnId(message) !== null;
}

/** provider 侧找某轮首条的下标：用户消息、带该 `turnId`、不是引导也不是运行时注入。 */
function providerTurnHeadIndex(provider: readonly AgentMessage[], turnId: string): number {
  return provider.findIndex(
    (message) =>
      message.role === "user" &&
      message.turnId === turnId &&
      !message.steerId &&
      !message.systemInjected,
  );
}

/** provider 里找不到锚点时的原因：含压缩摘要说明被压缩掉了，否则是没有 `turnId` 的旧历史。 */
function missingProviderReason(provider: readonly AgentMessage[]): AnchorUnavailableReason {
  return provider.some((message) => message.compressedSummary) ? "compacted" : "unanchored";
}

function turnIsActive(transcript: AgentTranscriptSnapshot): boolean {
  return transcript.turn?.state === "running" || transcript.turn?.state === "waiting_input";
}

/**
 * 编辑锚点：目标必须是轮次首条用户消息，且 provider 里能找到同轮次的首条。
 * 两个域的下标都返回，调用方据此在同一事务里截断。
 */
export function resolveEditAnchor(
  provider: readonly AgentMessage[],
  transcript: AgentTranscriptSnapshot,
  messageId: string,
): EditAnchor {
  const transcriptIndex = transcript.messages.findIndex((message) => message.id === messageId);
  const message = transcript.messages[transcriptIndex];
  if (!message) return { ok: false, reason: "message_not_found" };
  if (message.role !== "user" || message.origin) return { ok: false, reason: "not_turn_head" };
  const turnId = transcriptMessageTurnId(message);
  if (!turnId) return { ok: false, reason: "unanchored" };
  const providerIndex = providerTurnHeadIndex(provider, turnId);
  if (providerIndex < 0) return { ok: false, reason: missingProviderReason(provider) };
  return { ok: true, turnId, transcriptIndex, providerIndex };
}

/**
 * 分支锚点：复制到目标消息所在轮次结束为止。
 * 当前 running / waiting_input 的轮次不能分支；最后一轮整段复制，不需要锚点；
 * 中间轮按下一轮首条切，两个域各取该首条的下标。
 */
export function resolveBranchAnchor(
  provider: readonly AgentMessage[],
  transcript: AgentTranscriptSnapshot,
  messageId: string,
): BranchAnchor {
  const index = transcript.messages.findIndex((message) => message.id === messageId);
  const message = transcript.messages[index];
  if (!message) return { ok: false, reason: "message_not_found" };
  const turnId = transcriptMessageTurnId(message) ?? transcript.turn?.id ?? "";
  const nextHeadIndex = transcript.messages.findIndex(
    (candidate, i) => i > index && isTranscriptTurnHead(candidate),
  );
  if (nextHeadIndex < 0) {
    if (turnIsActive(transcript)) return { ok: false, reason: "active_turn" };
    return {
      ok: true,
      turnId,
      transcriptCut: transcript.messages.length,
      providerCut: provider.length,
    };
  }
  const nextTurnId = transcriptMessageTurnId(
    transcript.messages[nextHeadIndex] as AgentTranscriptMessage,
  );
  const providerCut = nextTurnId ? providerTurnHeadIndex(provider, nextTurnId) : -1;
  if (providerCut < 0) return { ok: false, reason: missingProviderReason(provider) };
  return { ok: true, turnId, transcriptCut: nextHeadIndex, providerCut };
}

/**
 * 历史接口用：每条消息的动作可用性。用户首条算 edit，每轮最后一条助手消息算 branch，
 * 其余消息不进结果；不可用时值是原因，前端据此禁用并在 Tip 里说明。
 */
export function messageActionAvailability(
  provider: readonly AgentMessage[],
  transcript: AgentTranscriptSnapshot,
): Map<string, MessageActions> {
  const result = new Map<string, MessageActions>();
  const messages = transcript.messages;
  messages.forEach((message, index) => {
    if (message.role === "user") {
      if (message.origin) return;
      const anchor = resolveEditAnchor(provider, transcript, message.id);
      result.set(message.id, { edit: anchor.ok ? true : anchor.reason });
      return;
    }
    for (let i = index + 1; i < messages.length; i++) {
      const later = messages[i] as AgentTranscriptMessage;
      if (isTranscriptTurnHead(later)) break;
      if (later.role === "assistant") return;
    }
    const anchor = resolveBranchAnchor(provider, transcript, message.id);
    result.set(message.id, { branch: anchor.ok ? true : anchor.reason });
  });
  return result;
}
