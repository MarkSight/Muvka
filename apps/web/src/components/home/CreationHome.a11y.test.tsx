import { readFileSync } from "node:fs";
import { ReferenceTray, type ReferenceTrayProps } from "@/components/generation/ReferenceTray";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AssetPicker, type AssetPickerProps } from "./AssetPicker";
import { CreationAssetInspector } from "./CreationAssetInspector";
import { CreationHomeShell } from "./CreationHomeShell";
import { CreationTimeline, type CreationTimelineProps } from "./CreationTimeline";
import { CreationWorkspace } from "./CreationWorkspace";
import type { AssetPickerItem } from "./assetPickerModel";
import type { TimelineRequestWithOutputs } from "./creationTimelineModel";

/* D-010 收尾（T-E06-F09-039）：可访问名、44px 触控目标、live region、
 * reduced motion、overflow-x 处理与 focus-visible token 规则。
 *
 * 前两组用例量静态 DOM；第三组读 `creationHome.css` 源码文本，因为静态渲染没有
 * layout 引擎，触控目标、动效兜底与焦点规则只能从声明里对账。 */

const cssSource = readFileSync(new URL("./creationHome.css", import.meta.url), "utf8");

/**
 * D-010 断言作用域：先剥掉 CSS 块注释再查 hex。
 *
 * 依据（T-E05-F02-022 授权改动）：为修复 axe `color-contrast` serious，注释里
 * 被要求写明对比度证据（如 `#71717a` 3.65:1 → `--color-zinc-400` 暗 `#a1a1aa`
 * ≈6.9:1 / 浅 `#6b6b76` ≈5.3:1）。hex 出现在说明性注释里不是调色板，声明体
 * 仍然必须 100% 走主题 token —— 所以只放宽注释，不放宽声明。
 */
const cssDeclarations = cssSource.replace(/\/\*[\s\S]*?\*\//g, "");

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    title,
  }: {
    href: string;
    children: React.ReactNode;
    title?: string;
  }) => React.createElement("a", { href, title }, children),
}));

function asset(id: string, overrides: Partial<AssetPickerItem> = {}): AssetPickerItem {
  return {
    id,
    mediaKind: "image",
    mediaType: "image/png",
    byteLength: 1024,
    width: 512,
    height: 512,
    durationMs: null,
    fps: null,
    hasAudioTrack: false,
    createdAt: 0,
    sourceKind: "generation_output",
    displayName: null,
    ...overrides,
  };
}

function renderShell(): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <CreationHomeShell />
    </QueryClientProvider>,
  );
}

/** 每个 button 必须带 aria-label 或非空的可见文字，否则算可访问名缺失。 */
function assertButtonsNamed(html: string, label: string) {
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  expect(buttons.length, `${label}: expected interactive buttons`).toBeGreaterThan(0);
  buttons.forEach((raw, index) => {
    const openTag = raw.slice(0, raw.indexOf(">") + 1);
    const text = raw
      .slice(raw.indexOf(">") + 1, -"</button>".length)
      .replace(/<[^>]*>/g, "")
      .trim();
    const ariaLabel = /aria-label="([^"]*)"/.exec(openTag)?.[1]?.trim() ?? "";
    expect(ariaLabel || text, `${label}: button #${index + 1} has no accessible name`).not.toBe("");
  });
}

/** 每个 input/select/textarea 必须带 aria-label（本仓库控件的统一做法）。 */
function assertFieldsLabeled(html: string, label: string) {
  const tags = html.match(/<(input|select|textarea)\b[^>]*>/g) ?? [];
  for (const tag of tags) {
    const ariaLabel = /aria-label="([^"]*)"/.exec(tag)?.[1]?.trim() ?? "";
    expect(ariaLabel, `${label}: unlabeled control ${tag}`).not.toBe("");
  }
}

const pickerProps: AssetPickerProps = {
  tab: "project",
  onTabChange: () => {},
  items: [
    asset("mv_1"),
    asset("mv_2", {
      mediaKind: "video",
      mediaType: "video/mp4",
      width: null,
      height: null,
      durationMs: 4000,
      hasAudioTrack: true,
    }),
  ],
  availableProjects: [{ id: "prj_1", name: "Game promo" }],
  selectedProjectId: "prj_1",
  onProjectChange: () => {},
  onAddToReferences: () => {},
};

const timelineProps: CreationTimelineProps = {
  requests: [
    {
      id: "req_1",
      state: "partially_succeeded",
      createdAt: 0,
      modality: "video",
      promptText: "a lighthouse",
      parentRequestId: "req_0",
      outputs: [
        { id: "out_1", requestId: "req_1", ordinal: 0, state: "ready", mediaVersionId: "mv_1" },
        {
          id: "out_2",
          requestId: "req_1",
          ordinal: 1,
          state: "failed",
          errorReason: "boom",
          mediaVersionId: null,
        },
      ],
    } satisfies TimelineRequestWithOutputs,
  ],
  onDownload: () => {},
  onUseAsReference: () => {},
  onVariant: () => {},
  onExtend: () => {},
  onRegenerate: () => {},
  onArchive: () => {},
};

const trayProps: ReferenceTrayProps = {
  inputs: [
    { mediaVersionId: "mv_a", role: "reference_image", ordinal: 0, frozenHash: "h_a" },
    { mediaVersionId: "mv_b", role: "reference_video", ordinal: 1, frozenHash: "h_b" },
  ],
  onRemove: () => {},
};

const RENDERERS: readonly [string, () => string][] = [
  ["AssetPicker", () => renderToStaticMarkup(<AssetPicker {...pickerProps} />)],
  ["CreationTimeline", () => renderToStaticMarkup(<CreationTimeline {...timelineProps} />)],
  [
    "CreationAssetInspector",
    () =>
      renderToStaticMarkup(
        <CreationAssetInspector
          version={asset("mv_1")}
          availableProjects={[{ id: "prj_1", name: "Game promo" }]}
          selectedProjectId="prj_1"
          onProjectChange={() => {}}
          preview={null}
          onArchivePreview={() => {}}
          onArchiveConfirm={() => {}}
          onRemoveFromPrivate={() => {}}
          picker={<div />}
        />,
      ),
  ],
  ["ReferenceTray", () => renderToStaticMarkup(<ReferenceTray {...trayProps} />)],
  ["CreationHomeShell", renderShell],
];

describe("CreationHome a11y: accessible names (D-010)", () => {
  for (const [label, render] of RENDERERS) {
    it(`names every interactive element in ${label}`, () => {
      const html = render();
      assertButtonsNamed(html, label);
      assertFieldsLabeled(html, label);
    });
  }
});

describe("CreationHome a11y: state and live regions (D-010)", () => {
  it("exposes pressed/expanded state on toggles", () => {
    const html = renderToStaticMarkup(<AssetPicker {...pickerProps} />);
    expect(html).toContain('aria-pressed="true"');
    const shell = renderShell();
    expect(shell).toContain("aria-expanded=");
  });

  it("keeps a polite live region in the timeline and the shell workspace", () => {
    const timeline = renderToStaticMarkup(<CreationTimeline {...timelineProps} />);
    expect(timeline).toContain('aria-live="polite" data-timeline-live="true"');
    // 装进 shell 中央区（时间线视图）后 live region 依然在——这就是 Shell 渲染的
    // 那个工作区。
    const workspace = renderToStaticMarkup(
      <CreationWorkspace
        restorePhase="ready"
        activeThreadId="thr_1"
        composer={<div />}
        timeline={<CreationTimeline {...timelineProps} />}
      />,
    );
    expect(workspace).toContain('aria-live="polite" data-timeline-live="true"');
  });
});

describe("CreationHome a11y: creationHome.css contracts (D-010/D-011)", () => {
  it("keeps the whole toolbar on one row: chips never wrap, overflow scrolls inside the chip strip", () => {
    const toolbarRule = cssSource.match(/\.generation-composer-spec\s*{([^}]*)}/s)?.[1] ?? "";
    const chipsRule = cssSource.match(/\.generation-composer-chips\s*{([^}]*)}/s)?.[1] ?? "";
    expect(toolbarRule).toContain("flex-wrap: nowrap");
    expect(chipsRule).toContain("flex-wrap: nowrap");
    // 窄视口兜底：chip 行自身横向滚动，高级选项与提交按钮仍钉在行尾。
    expect(chipsRule).toContain("overflow-x: auto");
  });

  it("declares 44px touch targets for the new controls", () => {
    const count = (cssSource.match(/min-height: 44px/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(12);
    // 20260925 重设计：spec 触发器与提交按钮本身即 44px（min-height 直接声明），
    // 不再走 2026-09-24 的 ::after 隐形热区层（gc-pill/gc-route 随 pill 行移除）。
    const triggerRule = cssSource.match(/\.generation-composer-trigger\s*{([^}]*)}/s)?.[1] ?? "";
    const submitRule = cssSource.match(/\.generation-composer-submit\s*{([^}]*)}/s)?.[1] ?? "";
    expect(triggerRule).toContain("min-height: 44px");
    expect(submitRule).toContain("min-height: 44px");
  });

  it("keeps the reduced-motion block for animated drawers", () => {
    expect(cssSource).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("keeps a fixed-width canvas with page-level horizontal scrolling", () => {
    // 整页桌面画布窄于视口时允许文档横向滚动；内部组件仍由各自的滚动区管理溢出。
    expect(cssSource).toMatch(/\.creation-shell\s*{[^}]*min-width: 1440px;/s);
    expect(cssSource).toMatch(/\.creation-shell\s*{[^}]*overflow: hidden;/s);
    expect(cssSource).toMatch(/\.asset-picker-grid\s*{[^}]*overflow-x: auto;/s);
    expect(cssSource).toMatch(/\.creation-center\s*{[^}]*min-width: 0;/s);
  });

  it("keeps the visible keyboard focus rule on the theme accent token", () => {
    expect(cssSource).toContain(":focus-visible");
    expect(cssSource).toContain("outline: 2px solid rgb(var(--color-accent))");
  });

  it("colors everything through theme tokens — no hex palette (D-010)", () => {
    // T-E05-F02-022 授权修 D-014 裁切 + axe 对比度后：hex 只允许出现在解释
    // 对比度的注释里；所有声明依旧是 rgb(var(--color-*)) token。
    expect(cssDeclarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
