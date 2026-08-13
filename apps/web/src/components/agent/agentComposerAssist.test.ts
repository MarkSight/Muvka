import { describe, expect, it } from "vitest";
import {
  type PendingQuestion,
  SUGGESTED_FOLLOWUP_MAX,
  type SlashCommand,
  extractSuggestedFollowups,
  isTextProposalInvocation,
  matchSlashCommand,
} from "./agentComposerAssist";

const commands: SlashCommand[] = [
  { id: "continue", template: "continue template" },
  { id: "extract-events", template: "extract events template" },
  { id: "generate-shots", template: "generate shots template" },
];

const pendingQuestion: PendingQuestion = {
  id: "question-1",
  question: "What should happen next?",
  choices: [
    { label: "Keep the current direction", value: "keep" },
    { label: "Raise the tension", value: "tension" },
    { label: "Change the setting", value: "setting" },
    { label: "Add a reversal", value: "reversal" },
  ],
};

describe("matchSlashCommand", () => {
  it("opens the whitelist at the beginning of a line", () => {
    expect(matchSlashCommand("/", 1, commands)).toEqual(commands);
  });

  it("filters commands by the text after the slash", () => {
    expect(matchSlashCommand("/extract", 8, commands)).toEqual([commands[1]]);
  });

  it("matches a slash at the beginning of the current line", () => {
    const input = "Earlier text\n/generate";

    expect(matchSlashCommand(input, input.length, commands)).toEqual([commands[2]]);
  });

  it("returns null when the slash is not at the current line start", () => {
    expect(matchSlashCommand("Use /extract", 12, commands)).toBeNull();
  });

  it("returns null when the cursor is not inside the input", () => {
    expect(matchSlashCommand("/continue", 99, commands)).toBeNull();
  });

  it("returns an empty list when a slash query has no whitelist match", () => {
    expect(matchSlashCommand("/unknown", 8, commands)).toEqual([]);
  });

  it("keeps the command template attached for the caller to insert", () => {
    expect(matchSlashCommand("/continue", 9, commands)?.[0]).toEqual({
      id: "continue",
      template: "continue template",
    });
  });

  it("does not submit or modify the input while matching", () => {
    const input = "/continue";

    matchSlashCommand(input, input.length, commands);

    expect(input).toBe("/continue");
  });
});

describe("extractSuggestedFollowups", () => {
  it("returns no chips without a pending question", () => {
    expect(extractSuggestedFollowups(null)).toEqual([]);
    expect(extractSuggestedFollowups(undefined)).toEqual([]);
  });

  it("returns only structured choice labels", () => {
    expect(extractSuggestedFollowups(pendingQuestion)).toEqual([
      "Keep the current direction",
      "Raise the tension",
      "Change the setting",
    ]);
  });

  it("caps chips at the contract maximum", () => {
    expect(extractSuggestedFollowups(pendingQuestion)).toHaveLength(SUGGESTED_FOLLOWUP_MAX);
  });

  it("returns no chips when the structured choices are empty", () => {
    expect(extractSuggestedFollowups({ ...pendingQuestion, choices: [] })).toEqual([]);
  });

  it("does not use the question text to invent chips", () => {
    expect(extractSuggestedFollowups({ ...pendingQuestion, choices: undefined })).toEqual([]);
  });

  it("preserves the choice label text and ignores values", () => {
    expect(
      extractSuggestedFollowups({
        ...pendingQuestion,
        choices: [{ label: "Use the exact choice", value: "different internal value" }],
      }),
    ).toEqual(["Use the exact choice"]);
  });
});

describe("isTextProposalInvocation", () => {
  it("allows proposal diffs only for text-bearing project writes", () => {
    expect(
      isTextProposalInvocation("write_project_state", {
        data: { kind: "script_episodes" },
      }),
    ).toBe(true);
    expect(
      isTextProposalInvocation("write_project_state", {
        data: { kind: "storyboards" },
      }),
    ).toBe(false);
  });

  it("does not classify reads or malformed calls as proposals", () => {
    expect(isTextProposalInvocation("read_project_state", { data: { kind: "chapters" } })).toBe(
      false,
    );
    expect(isTextProposalInvocation("write_project_state", null)).toBe(false);
  });
});
