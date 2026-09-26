/**
 * 输入框的辅助判定：斜杠命令匹配、文本提案识别、建议追问提取，全是纯函数。
 *
 * 数据通道：输入框的文本与光标位置 → 这里的纯函数 → `AgentConversation` 的候选菜单与 diff 卡片。
 * 边界：只管判定，不管插入文本、不发请求；判定规则各有回归测试（`agentComposerAssist.test.ts`）。
 */

/** 一条斜杠命令；`template` 是插入输入框的提示词原文，缺省只插入命令名。 */
export interface SlashCommand {
  id: string;
  /** 命令默认带的英文提示词文本，写给模型看，不是界面文案。 */
  template?: string;
}

/** 允许出现在候选里的命令白名单；不在此列的命令名一律匹配不到。 */
export const SLASH_COMMAND_WHITELIST: readonly SlashCommand[] = [
  { id: "continue", template: "Continue from the current context" },
  { id: "extract-events", template: "Extract the chapter events" },
  { id: "generate-shots", template: "Generate shot candidates" },
];

/** 值得弹前后对比卡的写入种类：都是长文本，逐字比对才有意义。 */
export const TEXT_PROPOSAL_KINDS = new Set([
  "chapters",
  "script_episodes",
  "planning_workspaces",
  "episode_production_workspace",
]);

/**
 * 这次工具调用是不是「文本提案」。
 *
 * 只在工具名是 `write_project_state` 且 `input.data.kind` 属于 {@link TEXT_PROPOSAL_KINDS} 时为 true；
 * 参数畸形一律返回 false，不抛错——调用方在渲染路径上用它。
 */
export function isTextProposalInvocation(toolName: string, input: unknown): boolean {
  if (toolName !== "write_project_state" || !input || typeof input !== "object") return false;
  const data = (input as { data?: unknown }).data;
  if (!data || typeof data !== "object") return false;
  const kind = (data as { kind?: unknown }).kind;
  return typeof kind === "string" && TEXT_PROPOSAL_KINDS.has(kind);
}

/** 待用户回答的问题的一个选项；`value` 是回传值，`label` 是展示文案。 */
export interface PendingQuestionChoice {
  label: string;
  value: string;
}

/** 服务端推来的待答问题；`choices` 缺省表示没有预设选项，由用户自由输入。 */
export interface PendingQuestion {
  id: string;
  question: string;
  choices?: readonly PendingQuestionChoice[];
}

/** 建议追问最多显示三个：输入框上方的 chip 位只放得下这么多。 */
export const SUGGESTED_FOLLOWUP_MAX = 3;

/** 光标所在行的起始下标；光标为 0 时按 `-1` 找不到换行，落在 0。 */
function currentLineStart(input: string, cursorPosition: number) {
  return input.lastIndexOf("\n", cursorPosition - 1) + 1;
}

/**
 * 按当前光标位置匹配斜杠命令。
 *
 * 返回 null 表示「这不是斜杠输入」（光标越界、或光标所在行不以 `/` 开头），调用方应关掉候选菜单；
 * 返回空数组表示「是斜杠输入但没有匹配项」，与 null 是不同的状态。
 * 命令名后已出现空白字符时返回空数组：那说明用户已经在写参数，不再匹配命令。
 */
export function matchSlashCommand(
  input: string,
  cursorPosition: number,
  commandWhitelist: readonly SlashCommand[],
): SlashCommand[] | null {
  if (!Number.isInteger(cursorPosition) || cursorPosition < 0 || cursorPosition > input.length) {
    return null;
  }

  const lineStart = currentLineStart(input, cursorPosition);
  const linePrefix = input.slice(lineStart, cursorPosition);
  if (!linePrefix.startsWith("/")) {
    return null;
  }

  const query = linePrefix.slice(1).toLocaleLowerCase();
  if (/\s/.test(query)) {
    return [];
  }

  return commandWhitelist.filter((command) => command.id.toLocaleLowerCase().startsWith(query));
}

/**
 * 从待答问题里取出建议追问的文案。
 *
 * 没有问题、没有 `choices` 或 `choices` 不是数组时返回空数组（绝不拿 `question` 正文编选项）；
 * 最多取 {@link SUGGESTED_FOLLOWUP_MAX} 条，跳过 `label` 不是字符串的项。返回的是展示文案，
 * 不返回 `value`。
 */
export function extractSuggestedFollowups(pendingQuestion: PendingQuestion | null | undefined) {
  if (!pendingQuestion || !Array.isArray(pendingQuestion.choices)) {
    return [];
  }

  return pendingQuestion.choices
    .slice(0, SUGGESTED_FOLLOWUP_MAX)
    .filter((choice): choice is PendingQuestionChoice => typeof choice?.label === "string")
    .map((choice) => choice.label);
}
