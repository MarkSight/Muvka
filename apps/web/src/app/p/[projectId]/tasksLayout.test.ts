import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("tasks page layout", () => {
  it("keeps task action buttons on one line with enough action-column width", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('className="w-28 px-3 py-2 font-medium"');
    expect(source).toContain('className="w-28 px-3 py-2 text-right"');
    expect(source).toContain(
      'className="btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-xs"',
    );
  });
});
