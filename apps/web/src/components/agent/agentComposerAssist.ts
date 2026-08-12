export interface SlashCommand {
  id: string;
  template?: string;
}

export const SLASH_COMMAND_WHITELIST: readonly SlashCommand[] = [
  { id: "continue", template: "Continue from the current context" },
  { id: "extract-events", template: "Extract the chapter events" },
  { id: "generate-shots", template: "Generate shot candidates" },
];

export const TEXT_PROPOSAL_KINDS = new Set([
  "chapters",
  "script_episodes",
  "planning_workspaces",
  "episode_production_workspace",
]);

export function isTextProposalInvocation(toolName: string, input: unknown): boolean {
  if (toolName !== "write_project_state" || !input || typeof input !== "object") return false;
  const data = (input as { data?: unknown }).data;
  if (!data || typeof data !== "object") return false;
  const kind = (data as { kind?: unknown }).kind;
  return typeof kind === "string" && TEXT_PROPOSAL_KINDS.has(kind);
}

export interface PendingQuestionChoice {
  label: string;
  value: string;
}

export interface PendingQuestion {
  id: string;
  question: string;
  choices?: readonly PendingQuestionChoice[];
}

export const SUGGESTED_FOLLOWUP_MAX = 3;

function currentLineStart(input: string, cursorPosition: number) {
  return input.lastIndexOf("\n", cursorPosition - 1) + 1;
}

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

export function extractSuggestedFollowups(pendingQuestion: PendingQuestion | null | undefined) {
  if (!pendingQuestion || !Array.isArray(pendingQuestion.choices)) {
    return [];
  }

  return pendingQuestion.choices
    .slice(0, SUGGESTED_FOLLOWUP_MAX)
    .filter((choice): choice is PendingQuestionChoice => typeof choice?.label === "string")
    .map((choice) => choice.label);
}
