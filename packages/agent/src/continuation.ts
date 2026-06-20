/**
 * Truncation / "announce-then-stop" guard.
 *
 * A recurring real failure: mid-workflow the model emits a forward-looking
 * sentence such as "现在写EP2剧本（…）。" or "Now I'll write the storyboard:" and
 * then returns with NO tool call. The main agent loop treats any tool-call-free
 * response as "turn complete", so the turn ends with the announced work never
 * done — the user sees the agent stop right after promising the next step.
 *
 * This module isolates the detection so it is unit-testable and so the loop
 * change in `session.ts` stays a two-line wiring. When a stall is detected the
 * loop injects ONE synthetic continuation (see CONTINUATION_NUDGE) and lets the
 * model take another round; it is bounded to once per turn so a model that
 * keeps stalling still terminates instead of looping forever.
 */

/** Injected once when a stall is detected, framed as a system instruction. */
export const CONTINUATION_NUDGE =
  "[SYSTEM] 你上一条消息宣告了下一步动作，但没有调用任何工具去执行它。" +
  "如果确有待执行的动作，请立即调用相应工具完成它，不要只用文字描述。" +
  "如果确实没有更多动作，请直接给出最终总结或用 request_user_feedback 提问。\n" +
  "[SYSTEM] Your previous message announced a next action but made no tool call. " +
  "If there is pending work, call the tool to perform it now instead of only describing it. " +
  "If there is genuinely nothing more to do, give a final summary or ask via request_user_feedback.";

export const REQUIRED_TOOL_NUDGE =
  "[SYSTEM] 当前激活的技能要求通过结构化工具完成写入，但本轮还没有成功调用必需工具。" +
  "不要用文字声称已经完成；请立即调用缺失的结构化写入工具，或用 request_user_feedback 说明阻塞原因。\n" +
  "[SYSTEM] The active skill requires a structured write tool before completion. " +
  "Do not claim completion in text; call the missing write tool now, or ask via request_user_feedback if blocked.";

const ENDS_WITH_QUESTION = /[?？]\s*$/;
const ENDS_WITH_COLON = /[:：]\s*$/;

// The announcement, when present, lives in the FINAL sentence/clause. Splitting
// first avoids matching a forward-looking verb that was already satisfied
// earlier in the same message (e.g. "我写了EP1。现在总结如下").
const SENTENCE_SPLIT = /[。！!？?\n]+/;

// First-person imminent action in Chinese: a lead-in adverb followed (within a
// short window) by an action verb. "现在写EP2" / "接下来我来生成分镜" etc.
const CN_ANNOUNCE =
  /(现在|接下来|下面|然后|马上|稍后|继续|先)[\s\S]{0,12}?(写|生成|创建|制作|调用|执行|读取|进入|开始|补充|撰写|编写)/;

// First-person imminent action in English.
const EN_ANNOUNCE = /\b(I['’]?ll|I will|I'm going to|let me|now I(?:'?ll| will)?|next,? I)\b/i;

// Directed at the USER ("you can / next you should") — a legitimate hand-off,
// not a stalled self-promise. Suppresses false positives.
const DIRECTED_AT_USER =
  /(你(可以|需要|来|自己|想)|请你|由你|您(可以|需要)|you (can|could|should|may))/i;

/**
 * True when `text` ends a turn by promising an action it did not perform.
 *
 * @param text             the assistant's final (tool-call-free) message
 * @param toolCallsThisTurn how many tool calls already ran this turn; a stall is
 *                          only meaningful mid-workflow, so a plain greeting or a
 *                          first-message answer (0 prior tool calls) never counts.
 */
export function isStalledAnnouncement(text: string, toolCallsThisTurn: number): boolean {
  if (toolCallsThisTurn < 1) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Ending by asking the user is a legitimate stop.
  if (ENDS_WITH_QUESTION.test(trimmed)) return false;
  // A dangling colon ("现在写入EP1剧本：") is the classic announce-then-stop.
  if (ENDS_WITH_COLON.test(trimmed)) return true;

  const sentences = trimmed
    .split(SENTENCE_SPLIT)
    .map((s) => s.trim())
    .filter(Boolean);
  const last = sentences[sentences.length - 1] ?? "";
  if (!last) return false;
  if (DIRECTED_AT_USER.test(last)) return false;
  return CN_ANNOUNCE.test(last) || EN_ANNOUNCE.test(last);
}
