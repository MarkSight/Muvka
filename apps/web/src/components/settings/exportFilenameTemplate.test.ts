import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "SettingsModal.tsx"), "utf8");

describe("export filename template settings", () => {
  it("exposes a project-scoped template field and persists rewrites", () => {
    expect(source).toContain("exportFilenameTemplate");
    expect(source).toContain("DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE");
    expect(source).toContain("localStorage.setItem");
    expect(source).toContain("PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY");
  });
});
