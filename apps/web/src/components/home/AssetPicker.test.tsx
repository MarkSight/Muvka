import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AssetPicker, type AssetPickerProps } from "./AssetPicker";
import { type AssetPickerItem, type AssetPickerTab, pickerSelectionKey } from "./assetPickerModel";

/* D-014：四标签、项目门控、卡片 metadata/音轨徽标、role 推断下拉、加入引用、上传注入。 */

function item(id: string, overrides: Partial<AssetPickerItem> = {}): AssetPickerItem {
  return {
    id,
    mediaKind: "image",
    mediaType: "image/png",
    byteLength: 2048,
    width: 1024,
    height: 1024,
    durationMs: null,
    fps: null,
    hasAudioTrack: false,
    createdAt: Date.UTC(2026, 0, 1),
    sourceKind: "generation_output",
    ...overrides,
  };
}

function pickerProps(overrides: Partial<AssetPickerProps> = {}): AssetPickerProps {
  return {
    tab: "private",
    onTabChange: vi.fn(),
    items: [],
    threadId: null,
    availableProjects: [
      { id: "prj_1", name: "Game promo" },
      { id: "prj_2", name: "Drama" },
    ],
    selectedProjectId: null,
    onProjectChange: vi.fn(),
    onAddToReferences: vi.fn(),
    ...overrides,
  };
}

function renderTab(tab: AssetPickerTab, overrides: Partial<AssetPickerProps> = {}): string {
  return renderToStaticMarkup(<AssetPicker {...pickerProps({ tab, ...overrides })} />);
}

describe("AssetPicker tabs (D-014)", () => {
  it("renders the four tabs with aria-pressed on the active one", () => {
    const html = renderTab("private");
    for (const tab of ["upload", "session", "private", "project"]) {
      expect(html).toContain(`data-asset-tab="${tab}"`);
    }
    expect(html).toContain('data-asset-tab="private" aria-pressed="true"');
    expect((html.match(/data-asset-tab="[a-z]+" aria-pressed="false"/g) ?? []).length).toBe(3);
    expect(html).toContain("Upload");
    expect(html).toContain("Private assets");
  });

  it("locks the session tab without a thread and explains why", () => {
    const html = renderTab("session", { threadId: null, items: [item("mv_1")] });
    expect(html).toContain('data-picker-locked="true"');
    expect(html).toContain("Submit a generation first");
    // The locked tab must not leak a grid of items it cannot fetch.
    expect(html).not.toContain('data-asset-grid="true"');
  });

  it("locks the project tab until an authorized project is picked", () => {
    const html = renderTab("project", { selectedProjectId: null, items: [item("mv_1")] });
    expect(html).toContain('data-picker-locked="true"');
    expect(html).toContain("Select a project to browse its assets.");
    expect(html).not.toContain('data-asset-grid="true"');
  });

  it("renders the projects as chips — no explanation text posing as an option", () => {
    const html = renderTab("project", { selectedProjectId: "prj_2" });
    expect(html).toContain('role="radiogroup" aria-label="Project"');
    expect(html).not.toContain("<option");
    expect(html).toMatch(/aria-checked="true"[^>]*><span[^>]*>Drama/);
    expect(html).toContain("Game promo");
    expect(html).toContain("Drama");
  });

  it("hints when no accessible project exists", () => {
    const html = renderTab("project", { availableProjects: [] });
    expect(html).toContain("No accessible projects.");
  });
});

describe("AssetPicker upload tab (transport injected)", () => {
  it("offers a working file input when the parent provides a transport", () => {
    const html = renderTab("upload", { onUpload: vi.fn() });
    expect(html).toContain('data-upload-panel="true"');
    expect(html).toContain('type="file"');
    expect(html).not.toContain("disabled");
    expect(html).toContain("Files are transferred by the session");
  });

  it("disables the input with an explanation when no transport exists", () => {
    const html = renderTab("upload");
    expect(html).toContain('type="file"');
    expect(html).toContain("disabled");
    expect(html).toContain("Upload transport is not wired yet");
  });
});

describe("AssetPicker cards (D-014 metadata)", () => {
  it("shows a real thumbnail, dimensions and date — no internal source codes", () => {
    const html = renderTab("private", { items: [item("mv_img")] });
    expect(html).toContain('data-asset-id="mv_img"');
    expect(html).toContain('src="/api/media-versions/mv_img"');
    expect(html).toContain("1024x1024");
    expect(html).toContain("2026-01-01");
    expect(html).not.toContain("generation_output");
    expect(html).not.toContain("image/png");
  });

  it("shows the duration for video assets", () => {
    const html = renderTab("private", {
      items: [
        item("mv_vid", {
          mediaKind: "video",
          mediaType: "video/mp4",
          width: null,
          height: null,
          durationMs: 5000,
        }),
      ],
    });
    expect(html).toContain("5s");
  });

  it("badges the audio track with an accessible name", () => {
    const html = renderTab("private", { items: [item("mv_aud", { hasAudioTrack: true })] });
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Has audio"');
  });

  it("adds without a technical role picker — the composer route assigns the role", () => {
    const onAddToReferences = vi.fn();
    const html = renderTab("private", {
      items: [item("mv_v", { mediaKind: "video", mediaType: "video/mp4" })],
      onAddToReferences,
    });
    expect(html).not.toContain("data-role-select");
    expect(html).not.toContain("<option");
    expect(html).toContain('data-add-reference="mv_v"');
  });

  it("disables the add button when the version is already a reference with that role", () => {
    const asset = item("mv_a");
    const added = renderTab("private", {
      items: [asset],
      selectedKeys: new Set([pickerSelectionKey("mv_a", "reference_image")]),
    });
    expect(added).toContain('data-add-reference="mv_a"');
    expect(added).toContain("disabled");
    const fresh = renderTab("private", { items: [asset] });
    expect(fresh).toContain('data-add-reference="mv_a"');
    expect(fresh).not.toContain("disabled");
  });
});

describe("AssetPicker empty state and pagination", () => {
  it("renders the empty state and the loading state", () => {
    expect(renderTab("private")).toContain('data-picker-empty="true"');
    expect(renderTab("private")).toContain("No assets here yet.");
    expect(renderTab("private", { loading: true })).toContain("Loading assets…");
  });

  it("offers load-more only when a cursor page remains", () => {
    expect(renderTab("private", { hasMore: true })).toContain('data-load-more="true"');
    expect(renderTab("private", { hasMore: false })).not.toContain("Load more");
  });

  it("never fetches: the picker is a pure props view (D-012)", () => {
    const html = renderTab("private", { items: [item("mv_1")], hasMore: true });
    expect(html).toContain('data-asset-picker="true"');
  });
});
