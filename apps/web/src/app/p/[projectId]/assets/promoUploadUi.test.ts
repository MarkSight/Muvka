import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");

describe("promo asset upload UI", () => {
  it("supports multi-file three-view uploads and renders both result columns", () => {
    expect(source).toContain("multiple");
    expect(source).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(source).toContain('name="files"');
    expect(source).toContain('sheetKind === "three_view"');
    expect(source).toContain("created.map");
    expect(source).toContain("rejected.map");
  });

  it("disables repeat submission while the non-idempotent upload is pending", () => {
    expect(source).toContain("disabled={uploadMut.isPending || files.length === 0}");
  });
});
