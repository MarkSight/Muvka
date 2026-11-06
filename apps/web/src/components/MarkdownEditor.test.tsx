import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";

vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: {} }) }));
vi.mock("@/components/MentionTextarea", () => ({
  MentionTextarea: (props: {
    onSelect: React.ReactEventHandler<HTMLTextAreaElement>;
    onKeyUp: React.KeyboardEventHandler<HTMLTextAreaElement>;
  }) => (
    <textarea
      aria-label="editor"
      value="@[asset:very-long-asset-name] tail"
      readOnly
      onSelect={props.onSelect}
      onKeyUp={props.onKeyUp}
    />
  ),
}));
vi.mock("@/components/SelectionToolbar", () => ({
  SelectionToolbar: ({ scope }: { scope: string }) => <span data-testid="scope">{scope}</span>,
}));
afterEach(cleanup);

it("classifies the displayed selection after a mention with a different stored length", () => {
  render(
    <MarkdownEditor
      content=""
      onSave={() => {}}
      mentionProjectId="p1"
      draftState={{
        value: "@[asset:x] tail",
        editing: true,
        onChange: () => {},
        onEditingChange: () => {},
      }}
    />,
  );
  const editor = screen.getByLabelText("editor") as HTMLTextAreaElement;
  editor.setSelectionRange(29, 33);
  fireEvent.select(editor);
  expect(screen.getByTestId("scope").textContent).toBe("word");
});
