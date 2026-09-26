import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationAssetInspector, type CreationAssetInspectorProps } from "./CreationAssetInspector";
import type { AssetPickerItem } from "./assetPickerModel";
import type { ArchivePreviewState, InspectorMembership } from "./creationAssetInspectorModel";

/**
 * 资产检查器（`CreationAssetInspector`）的静态 DOM 契约（设计 D-008/D-013/D-015）：
 * metadata 与来源、membership 列表、归档预览三态、危险动作两步确认、不泄露路径与 secret。
 *
 * 断言基于 `renderToStaticMarkup` 的 HTML 字符串；组件内只在「解除」动作上有一个确认态 state，
 * 状态迁移由 `creationAssetInspectorModel` 的模型测试锁定，这里只覆盖两种静态形态。
 * fixture：`byteLength` 取 1_258_291 是为了让展示层落到 `1.2 MB` 这条格式化分支；
 * `createdAt` 固定 2026-01-01、`durationMs` 5000 分别渲染 `2026-01-01` 与 `5s`。
 */

function version(overrides: Partial<AssetPickerItem> = {}): AssetPickerItem {
  return {
    id: "mv_1",
    mediaKind: "video",
    mediaType: "video/mp4",
    byteLength: 1_258_291,
    width: 1920,
    height: 1080,
    durationMs: 5000,
    fps: 24,
    hasAudioTrack: true,
    createdAt: Date.UTC(2026, 0, 1),
    sourceKind: "generation_output",
    displayName: null,
    ...overrides,
  };
}

function preview(overrides: Partial<ArchivePreviewState> = {}): ArchivePreviewState {
  return {
    mediaVersionId: "mv_1",
    targetProjectId: "prj_1",
    targetScopeId: "scope_1",
    newMembership: true,
    noByteCopy: true,
    lineageVersionIds: ["mv_0"],
    ...overrides,
  };
}

const projects = [
  { id: "prj_1", name: "Game promo" },
  { id: "prj_2", name: "Drama" },
];

function inspectorProps(
  overrides: Partial<CreationAssetInspectorProps> = {},
): CreationAssetInspectorProps {
  return {
    version: null,
    availableProjects: projects,
    selectedProjectId: null,
    onProjectChange: () => {},
    preview: null,
    ...overrides,
  };
}

describe("CreationAssetInspector empty state and picker slot", () => {
  it("renders the empty state and still hosts the picker slot", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps()}
        picker={<div data-testid="picker-slot">picker</div>}
      />,
    );
    expect(html).toContain('data-asset-inspector="true"');
    expect(html).toContain('data-inspector-empty="true"');
    expect(html).toContain("Select an asset to inspect it.");
    expect(html).toContain("picker-slot");
  });
});

describe("CreationAssetInspector metadata (D-013 来源可见)", () => {
  it("renders the technical metadata of the selected version", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector {...inspectorProps({ version: version() })} />,
    );
    expect(html).toContain('data-inspector-metadata="true"');
    expect(html).toContain("video/mp4");
    expect(html).toContain("1920x1080");
    expect(html).toContain("5s");
    expect(html).toContain("24");
    expect(html).toContain("1.2 MB");
    expect(html).toContain("2026-01-01");
    expect(html).toContain("generation_output");
  });

  it("declares the audio-track presence and absence", () => {
    const withAudio = renderToStaticMarkup(
      <CreationAssetInspector {...inspectorProps({ version: version() })} />,
    );
    expect(withAudio).toContain("Present");
    const silent = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({
          version: version({
            hasAudioTrack: false,
            fps: null,
            width: null,
            height: null,
            durationMs: null,
          }),
        })}
      />,
    );
    expect(silent).toContain("None");
    // 空值安全：缺尺寸/时长/fps 时不渲染空行（例如不出现帧率行）。
    expect(silent).not.toContain("Frame rate");
  });

  it("lists the membership scopes it is saved in", () => {
    const memberships: InspectorMembership[] = [
      { scopeKind: "private", label: "Private creation" },
      { scopeKind: "project", label: "Game promo" },
    ];
    const html = renderToStaticMarkup(
      <CreationAssetInspector {...inspectorProps({ version: version(), memberships })} />,
    );
    expect(html).toContain('data-inspector-memberships="true"');
    expect(html).toContain("Saved in");
    expect(html).toContain("Game promo");
  });

  it("hides the membership section when nothing was passed", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector {...inspectorProps({ version: version() })} />,
    );
    expect(html).not.toContain('data-inspector-memberships="true"');
  });
});

describe("CreationAssetInspector archive flow (C-008/D-008)", () => {
  it("gates the preview button on a chosen target project", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({ version: version(), onArchivePreview: vi.fn() })}
      />,
    );
    expect(html).toContain('data-archive-preview="true"');
    expect(html).toContain("disabled");
    expect(html).toContain("Choose a target project first.");
  });

  it("renders the new-membership plan with no-byte-copy and lineage count", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({
          version: version(),
          selectedProjectId: "prj_1",
          preview: preview(),
          onArchiveConfirm: vi.fn(),
        })}
      />,
    );
    expect(html).toContain('data-archive-plan="new"');
    expect(html).toContain("A new project membership will be created.");
    expect(html).toContain("No bytes are copied");
    expect(html).toContain("1 lineage versions");
    expect(html).toContain('data-archive-confirm="true"');
    expect(html).toContain("Archive now");
  });

  it("reads a duplicate archive as 'already a project asset' without a confirm button", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({
          version: version(),
          selectedProjectId: "prj_1",
          preview: preview({ newMembership: false, lineageVersionIds: [] }),
          onArchiveConfirm: vi.fn(),
        })}
      />,
    );
    expect(html).toContain('data-archive-plan="existing"');
    expect(html).toContain("Already a project asset.");
    expect(html).not.toContain('data-archive-confirm="true"');
  });

  it("renders no plan when the preview belongs to another version/target", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({
          version: version(),
          preview: preview({ mediaVersionId: "mv_other", targetProjectId: "prj_2" }),
        })}
      />,
    );
    expect(html).not.toContain("data-archive-plan");
  });

  it("reports a failed preview honestly", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({ version: version(), archiveError: true, onArchivePreview: vi.fn() })}
      />,
    );
    expect(html).toContain('data-archive-error="true"');
    expect(html).toContain("The archive plan could not be loaded.");
  });
});

describe("CreationAssetInspector dangerous action (D-015)", () => {
  it("renders the two-step remove flow when the callback is provided", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({ version: version(), onRemoveFromPrivate: vi.fn() })}
      />,
    );
    expect(html).toContain('data-inspector-danger="true"');
    expect(html).toContain('data-remove-step="arm"');
    expect(html).toContain("Remove from private assets");
    expect(html).toContain("Removing only ends the private membership");
    // 初始只渲染「解除」这一步；确认文案要等用户点过才出现（迁移由模型测试锁定）。
    expect(html).not.toContain('data-remove-step="confirm"');
  });

  it("renders no remove section without the callback (no fake affordance)", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector {...inspectorProps({ version: version() })} />,
    );
    expect(html).not.toContain('data-inspector-danger="true"');
  });
});

describe("CreationAssetInspector persistence safety (D-023)", () => {
  it("never renders physical paths, provider URLs or dataRef-shaped strings", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        {...inspectorProps({
          version: version({ sourceKind: "generation_output" }),
          preview: preview(),
          onArchiveConfirm: vi.fn(),
          onArchivePreview: vi.fn(),
          onRemoveFromPrivate: vi.fn(),
        })}
      />,
    );
    expect(html).not.toMatch(/dataRef|sha256|\/data\//i);
    // 渲染结果里不得出现 provider URL（`xmlns` 命名空间先剥掉再匹配）。
    const withoutXmlns = html.replace(/xmlns="[^"]*"/g, "");
    expect(withoutXmlns).not.toMatch(/https?:\/\//);
  });
});
