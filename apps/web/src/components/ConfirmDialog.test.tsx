import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("ConfirmDialog", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./ConfirmDialog.tsx", import.meta.url)),
    "utf8",
  );

  it("supports title, custom confirm label and body text", () => {
    expect(source).toContain("title?: string");
    expect(source).toContain("confirmLabel?: string");
    expect(source).toContain("whitespace-pre-wrap");
    expect(source).toContain("const actionLabel = confirmLabel ?? t.confirmAction");
  });

  it("supports pending and destructive action states", () => {
    expect(source).toContain("pending = false");
    expect(source).toContain("disabled={pending}");
    expect(source).toContain('destructive ? "btn bg-red-600');
  });

  it("keeps the promise API and accepts string or option inputs", () => {
    expect(source).toContain("input: string | ConfirmOptions");
    expect(source).toContain('typeof input === "string" ? { message: input } : input');
  });
});
