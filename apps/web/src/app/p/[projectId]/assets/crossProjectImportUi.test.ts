import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
const importer = source.slice(
  source.indexOf("function ImportRow"),
  source.indexOf("type PromoUploadType"),
);

describe("cross-project asset import UI", () => {
  it("filters source assets by project, type, and name", () => {
    expect(importer).toContain('aria-label="cross-project-import"');
    expect(importer).toContain("importTypeFilter");
    expect(importer).toContain("importNameFilter");
    expect(importer).toContain("filterCrossProjectAssets");
    expect(importer).toContain("sourceProjectId");
  });

  it("shows filtered thumbnails with multi-select and one batch action", () => {
    expect(importer).toContain("selectedImportIds");
    expect(importer).toContain("checked={selectedImportIds.has(asset.id)}");
    expect(importer).toContain("filteredSourceAssets.map");
    expect(importer).toContain("importSelectedAssets");
    expect(importer).toContain("Promise.all");
  });

  it("uses only the existing assets import endpoint and does not copy media in the UI", () => {
    expect(importer).toContain("/api/projects/${projectId}/assets/import");
    expect(importer).toContain("sourceAssetId: assetId");
    expect(importer).not.toContain("fetch(");
    expect(importer).not.toContain("FileSystem");
    expect(importer).not.toContain("copyFile");
  });
});
