/**
 * 截断守卫：识别「先宣告、后停住」的回复。
 *
 * 这不是假想问题：工作流走到一半，模型会输出一句前瞻性的话（如「现在写EP2剧本（…）。」或
 * 英文的 "Now I'll write the storyboard:"），然后不带任何工具调用就返回。主 Agent 循环把
 * 「没有工具调用」一律当成本轮完成，于是宣告的动作从未执行，用户看到 Agent 刚承诺下一步就停了。
 *
 * 检测逻辑单独放这里，便于单测；`session.ts` 里的接线只有两行。命中停滞时注入一次
 * `CONTINUATION_NUDGE`，让模型再走一轮；每轮最多一次，所以一直停滞的模型仍会正常结束，
 * 不会无休止地循环下去。
 */

/** 检测到停滞时注入一次，正文按 system 指令的口吻措辞。 */
export const CONTINUATION_NUDGE =
  "[SYSTEM] 你上一条消息宣告了下一步动作，但没有调用任何工具去执行它。" +
  "如果确有待执行的动作，请立即调用相应工具完成它，不要只用文字描述。" +
  "如果确实没有更多动作，请直接给出最终总结或用 request_user_feedback 提问。\n" +
  "[SYSTEM] Your previous message announced a next action but made no tool call. " +
  "If there is pending work, call the tool to perform it now instead of only describing it. " +
  "If there is genuinely nothing more to do, give a final summary or ask via request_user_feedback.";

/**
 * 技能要求结构化写入工具、但本轮还没成功调用它时注入。
 *
 * `session.ts`（主循环）和 `toolLoop.ts`（隔离子循环）各有一份注入计数，上限都是 2 次；
 * 用满后不再注入，改为按普通完成处理。
 */
export const REQUIRED_TOOL_NUDGE =
  "[SYSTEM] 当前激活的技能要求通过结构化工具完成写入，但本轮还没有成功调用必需工具。" +
  "不要用文字声称已经完成；请立即调用缺失的结构化写入工具，或用 request_user_feedback 说明阻塞原因。\n" +
  "[SYSTEM] The active skill requires a structured write tool before completion. " +
  "Do not claim completion in text; call the missing write tool now, or ask via request_user_feedback if blocked.";

/**
 * 连续两轮「工具名 + 参数 + 结果」完全一致且必需工具未提交时注入。
 *
 * 2026-10-10 产品决策（docs/designs/2026-10-10-生成任务不停止与来源锁定.md）：停滞不再终止
 * 回合，改为催促模型立即提交必需工具或换方式推进，暂停后继续；真正的停止护栏回到
 * 调用/输出预算（budget_exhausted，允许停止）与 AbortSignal（用户暂停/掉线）。
 */
export const STALL_NUDGE =
  "[SYSTEM] 你连续两轮提交了完全相同的工具调用且结果没有任何变化，这是原地打转。" +
  "不要原样重试：如果待写入的内容已经就绪，请立即用结构化写入工具提交完整内容；" +
  "否则换一种方式推进（读取缺失的信息、修改参数，或直接说明阻塞原因）。\n" +
  "[SYSTEM] You repeated the exact same tool call with unchanged results and made no progress. " +
  "Do not repeat it: if the content to write is ready, call the structured write tool now with the full payload; " +
  "otherwise change your approach (read what is missing, vary the arguments, or state the blocker).";

/** 以问号收尾属于把决定权交回用户，是合法结束。 */
const ENDS_WITH_QUESTION = /[?？]\s*$/;
/** 悬空冒号（「现在写入EP1剧本：」）是最典型的「宣告完就停」。 */
const ENDS_WITH_COLON = /[:：]\s*$/;

// 宣告动作的句子在最后一句/最后一个分句里。先切句再匹配，可以避开同一段里已经兑现过的
// 前瞻动词（例如「我写了EP1。现在总结如下」——前半句的「写了」不该触发）。
const SENTENCE_SPLIT = /[。！!？?\n]+/;

// 中文的第一人称即时动作：引导副词 + 短窗口内的动作动词。
// 命中「现在写EP2」「接下来我来生成分镜」这类句子。
const CN_ANNOUNCE =
  /(现在|接下来|下面|然后|马上|稍后|继续|先)[\s\S]{0,12}?(写|生成|创建|制作|调用|执行|读取|进入|开始|补充|撰写|编写)/;

// 英文的第一人称即时动作。
const EN_ANNOUNCE = /\b(I['’]?ll|I will|I'm going to|let me|now I(?:'?ll| will)?|next,? I)\b/i;

// 指向用户（「你可以…」「接下来你…」）是正常的交接，不是模型对自己的承诺。
// 这条否掉一部分误报。
const DIRECTED_AT_USER =
  /(你(可以|需要|来|自己|想)|请你|由你|您(可以|需要)|you (can|could|should|may))/i;

/**
 * `text` 是否以「承诺了动作但没做」的方式结束本轮。
 *
 * @param text             助手本轮最后一条无工具调用的消息
 * @param toolCallsThisTurn 本轮已执行的工具调用次数；停滞只在工作流中途有意义，
 *                          所以纯打招呼或首条回答（此前 0 次工具调用）一律不算。
 */
export function isStalledAnnouncement(text: string, toolCallsThisTurn: number): boolean {
  if (toolCallsThisTurn < 1) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  // 以提问收尾是合法停止。
  if (ENDS_WITH_QUESTION.test(trimmed)) return false;
  // 悬空冒号（「现在写入EP1剧本：」）是经典的「宣告完就停」。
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
