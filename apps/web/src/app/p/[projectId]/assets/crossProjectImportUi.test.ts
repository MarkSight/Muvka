/**
 * 跨项目资产导入界面的 tripwire：导入面板只能调既有的 `assets/import` 接口。
 *
 * 为什么读源码而不是渲染：断言的对象是「面板里有没有发起自己的请求、有没有把复制字节
 * 的活儿搬到前端」，这类调用形态在源码文本上一目了然，渲染反而要造出更多替身。
 * 守护的契约：面板按项目/类型/名称筛选源资产、多选后一次批处理提交；UI 不得自己
 * `fetch(`、不得引入 FileSystem/copyFile 这类复制路径 —— 跨项目复用只挂 join 行，
 * 媒体字节由服务端 `assets/import` 复用，前端不搬字节。
 * 切片用函数名当锚点（`function ImportRow` → `function AssetCard`），改页面结构时同步。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
const importer = source.slice(
  source.indexOf("function ImportRow"),
  source.indexOf("function AssetCard"),
);

describe("cross-project asset import UI", () => {
  it("filters source assets by project, type, and name", () => {
    expect(importer).toContain("aria-label={t.importFromProject}");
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
    // `query.refetch()` reuses the existing query; only forbid raw fetch calls.
    expect(importer).not.toMatch(/\bfetch\s*\(/);
    expect(importer).not.toContain("FileSystem");
    expect(importer).not.toContain("copyFile");
  });
});
