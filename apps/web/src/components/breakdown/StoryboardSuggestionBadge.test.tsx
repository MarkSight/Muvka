import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoryboardSuggestionBadge } from "./StoryboardSuggestionBadge";

describe("StoryboardSuggestionBadge", () => {
  afterEach(cleanup);
  it("does not show a badge without pending suggestions", () => {
    const { container } = render(
      <StoryboardSuggestionBadge suggestions={[]} onResolve={vi.fn()} />,
    );
    expect(container.textContent).toBe("");
  });
  it("asks for confirmation with the count before applying all", () => {
    const onResolve = vi.fn();
    render(
      <StoryboardSuggestionBadge
        suggestions={[
          {
            id: "a",
            current: {},
            suggested: { durationMs: 1000 },
            fieldStates: { durationMs: "pending" },
          },
        ]}
        onResolve={onResolve}
      />,
    );
    fireEvent.click(screen.getByText("Suggested"));
    fireEvent.click(screen.getByText("Apply all"));
    expect(screen.getByText(/1 storyboard/)).toBeTruthy();
    expect(onResolve).not.toHaveBeenCalled();

    // Confirming triggers onResolve
    fireEvent.click(screen.getByText("Confirm"));
    expect(onResolve).toHaveBeenCalledWith([
      {
        suggestionId: "a",
        adopt: ["durationMs"],
        dismiss: [],
      },
    ]);
  });

  it("adopts a single field and shows undo toast", () => {
    const onResolve = vi.fn();
    const onRevert = vi.fn();
    render(
      <StoryboardSuggestionBadge
        suggestions={[
          {
            id: "sug-1",
            current: { shotSize: "medium_shot" },
            suggested: { shotSize: "close_up" },
            fieldStates: { shotSize: "pending" },
          },
        ]}
        onResolve={onResolve}
        onRevert={onRevert}
      />,
    );
    fireEvent.click(screen.getByText("Suggested"));
    fireEvent.click(screen.getByText("Apply"));

    expect(onResolve).toHaveBeenCalledWith([
      {
        suggestionId: "sug-1",
        adopt: ["shotSize"],
        dismiss: [],
      },
    ]);
    expect(screen.getByText("Suggestion reverted")).toBeTruthy();
    fireEvent.click(screen.getByText("Undo"));
    expect(onRevert).toHaveBeenCalledWith("sug-1", ["shotSize"]);
  });
});
