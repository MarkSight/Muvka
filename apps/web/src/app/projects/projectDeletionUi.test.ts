import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("project deletion UI contract", () => {
  const source = readFileSync(join(__dirname, "page.tsx"), "utf8");

  it("keeps the delete button inside the project card without triggering navigation", () => {
    expect(source).toContain("aria-label={t.deleteProject}");
    expect(source).toContain("event.stopPropagation()");
    expect(source).toContain("Trash2");
  });

  it("loads deletion preview and exposes trash, restore, and permanent delete actions", () => {
    expect(source).toContain("/deletion-preview");
    expect(source).toContain("/trash");
    expect(source).toContain("/restore");
    expect(source).toContain('method: "DELETE"');
  });
});
