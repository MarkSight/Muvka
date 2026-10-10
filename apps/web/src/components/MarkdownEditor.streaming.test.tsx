// @vitest-environment jsdom
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";

describe("MarkdownEditor streaming", () => {
  afterEach(() => {
    cleanup();
  });

  it("regression: active stream renders plain text instead of re-parsing long markdown（2026-10-10）", () => {
    render(
      <I18nProvider>
        <MarkdownEditor
          content="Saved"
          heading="Skeleton"
          onSave={() => undefined}
          streaming={{ text: "# Long skeleton\n\n**bold**", active: true }}
        />
      </I18nProvider>,
    );

    expect(screen.queryByRole("heading", { level: 1, name: "Long skeleton" })).toBeNull();
    expect(document.body.textContent).toContain("# Long skeleton");
    expect(document.body.textContent).toContain("**bold**");
  });
});
