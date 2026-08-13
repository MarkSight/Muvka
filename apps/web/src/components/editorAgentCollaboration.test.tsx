import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";
import { OutlineSidebar } from "./OutlineSidebar";
import { AgentProposalDiffCard } from "./agent/AgentProposalDiffCard";
import { SlashCommandMenu } from "./agent/SlashCommandMenu";
import { GenerationContextPanel } from "./generationContextPanelUI";

describe("editor and Agent collaboration consumers", () => {
  it("renders the real editor collaboration surfaces with accessible actions", () => {
    const html = renderToStaticMarkup(
      <div>
        <MarkdownEditor
          content="Before"
          onSave={() => undefined}
          streaming={{ text: "Before generated", active: true, targetRange: { start: 0, end: 6 } }}
        />
        <MarkdownEditor
          content="Before"
          onSave={() => undefined}
          rewrite={{
            suggestion: { scope: "sentence", before: "Before", after: "After" },
          }}
        />
        <OutlineSidebar chapters={[{ id: "ch_1", title: "Chapter 1", index: 0 }]} />
        <GenerationContextPanel
          view={{
            mem: { status: "empty", items: [] },
            pinnedCards: { status: "ok", items: [{ id: "pin_1", kind: "note", label: "Pinned" }] },
            defaultBoundary: { includesChapterSummary: true },
          }}
        />
        <SlashCommandMenu commands={[{ id: "continue" }]} onSelect={() => undefined} />
        <AgentProposalDiffCard
          before="old"
          after="new"
          onAccept={() => undefined}
          onReject={() => undefined}
        />
      </div>,
    );
    expect(html).toContain("Before generated");
    expect(html).toContain("After");
    expect(html).toContain("Chapter 1");
    expect(html).toContain("Pinned");
    expect(html).toContain("/continue");
    expect(html).toContain("Apply proposal");
  });
});
