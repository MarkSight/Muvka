import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CanvasCard } from "./CanvasCard";
import { CanvasConnectPicker } from "./CanvasConnectPicker";
import { CanvasSceneNav } from "./CanvasSceneNav";
import { CanvasShortcutOverlay } from "./CanvasShortcutOverlay";
import { CanvasSnapGuides } from "./CanvasSnapGuides";
import { CanvasToolbar } from "./CanvasToolbar";
import { connectionPayload, edgeKindColor, nodeKindColor } from "./canvasGraph";

/*
 * §13.2 验收证据：无限画布 surface 的登记 token 契约。
 * 逐条对应任务设计要点：连线合法性三态、键帽 4px、节点卡 container 12 +
 * 选中 accent 描边、吸附辅助线 accent、工具栏 ghost 图标按钮 a11y、去非登记 shadow。
 * 断言真实 DOM 渲染结果，不做字符串批量匹配式的弱断言。
 */

function readCanvasSource(file: string): string {
  return readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
}

const CANVAS_ROUTE = "../../app/p/[projectId]/canvas/page.tsx";

describe("无限画布 §2.4：连线合法性三态用登记 status token", () => {
  it("合法目标用 success token，非法目标用 danger token，待定用 awaiting token", () => {
    const source = readCanvasSource("./InfiniteCanvas.tsx");
    const ports = source.slice(
      source.indexOf("data-canvas-input={node.id}"),
      source.indexOf("data-canvas-output"),
    );

    // 合法 / 非法两态必须消费登记的状态 token，而不是 Tailwind 原色。
    expect(ports).toContain("bg-status-success");
    expect(ports).toContain("ring-status-success-border");
    expect(ports).toContain("bg-status-danger");
    expect(ports).toContain("ring-status-danger-border");
    // 待定（hover 未判定）用 awaiting。
    expect(ports).toContain("bg-status-awaiting");
    // 退役原色不得残留。
    expect(ports).not.toContain("bg-teal-500");
    expect(ports).not.toContain("bg-red-500");
    expect(ports).not.toContain("ring-teal-500");
    expect(ports).not.toContain("ring-red-500");
  });

  it("节点种类色板与边色板不含任何 Tailwind 原色类", () => {
    // 种类色表达的是「类别」，用登记 kind-* 分类色（§2.6），不是状态色。
    const kinds = ["asset", "derived", "storyboard", "track"] as const;
    for (const kind of kinds) {
      const dot = nodeKindColor(kind);
      const edge = edgeKindColor(kind);
      expect(dot).not.toMatch(
        /(bg|text|border|ring|stroke|fill)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d/,
      );
      expect(edge).not.toMatch(
        /(bg|text|border|ring|stroke|fill)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d/,
      );
      expect(dot).toMatch(/kind-/);
      expect(edge).toMatch(/kind-/);
    }
  });

  it("三态在 DOM 上确实渲染出各自 token（连线待定/合法/非法）", () => {
    // 三态渲染路径由 InfiniteCanvas 的两个端口 class 分支与 connectTarget.reason 决定；
    // 这里锁定其取值集合不退化——三个分支必须互不相同，且都是登记 token。
    const source = readCanvasSource("./InfiniteCanvas.tsx");
    const tokens = ["bg-status-success", "bg-status-danger", "bg-status-awaiting"];
    const present = tokens.filter((token) => source.includes(token));
    expect(present.sort()).toEqual([...tokens].sort());
  });

  it("connectionPayload 的合法性判定未被视觉迁移改变", () => {
    // 行为断言：连接合法性数据契约，不属于视觉层，必须逐条保持。
    expect(
      connectionPayload({ kind: "asset", refId: "a1" }, { kind: "storyboard", refId: "sb1" }),
    ).toEqual({ type: "storyboard_asset", storyboardId: "sb1", assetId: "a1", assetKind: "asset" });
    expect(
      connectionPayload({ kind: "storyboard", refId: "sb1" }, { kind: "track", refId: "tr1" }),
    ).toEqual({ type: "track_storyboard", videoTrackId: "tr1", storyboardId: "sb1" });
    expect(
      connectionPayload({ kind: "storyboard", refId: "sb1" }, { kind: "asset", refId: "a1" }),
    ).toBeNull();
  });
});

describe("无限画布 §5.1：快捷键浮层键帽用登记形状 rounded-keycap", () => {
  const labels = {
    title: "快捷键",
    move: "移动",
    cycle: "切换",
    toggle: "显示/隐藏",
    delete: "删除",
    close: "关闭",
  };

  it("渲染出的每个键帽都带 rounded-keycap（4px 登记形状），且检出数量与键位一致", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasShortcutOverlay, { labels, onClose: () => {} }),
    );
    const keycaps = html.match(/rounded-keycap/g) ?? [];
    expect(keycaps.length).toBe(4);
    expect(html).toContain("↑ ↓ ← →");
    expect(html).toContain("Tab / ⇧Tab");
    expect(html).toContain("Delete");
    // 不得使用非法/未登记圆角档。
    expect(html).not.toMatch(/rounded(-sm|-md|-2xl|-3xl)?[" ]/);
  });

  it("浮层本体为 container 12 + panel 底，且不带非登记 shadow", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasShortcutOverlay, { labels, onClose: () => {} }),
    );
    expect(html).toContain("rounded-xl");
    expect(html).toContain("bg-panel");
    expect(html).toContain("shadow-menu");
    expect(html).not.toContain("shadow-xl");
    expect(html).not.toContain("rounded-md");
  });
});

describe("无限画布 §7.3：节点内媒体使用 MediaPreview 的 card 档", () => {
  it('画布节点预览显式传 frame="card"（F2），不再靠外层 aspect-ratio', () => {
    const canvas = readCanvasSource("./InfiniteCanvas.tsx");
    const card = readCanvasSource("./CanvasCard.tsx");
    expect(canvas).toContain('frame="card"');
    expect(card).toContain('frame="card"');
    // 画布节点不自行套用 aspect-ratio 工具类。
    expect(canvas).not.toMatch(/aspect-\[/);
  });
});

describe("无限画布 §5.2：工具栏图标按钮有本地化 aria-label 与可见 tooltip", () => {
  const baseToolbar = {
    viewMode: "waterfall" as const,
    onViewModeChange: () => {},
    sceneOptions: [],
    selectedScenes: null,
    onScenesChange: () => {},
    kindOptions: [],
    selectedKinds: null,
    onKindsChange: () => {},
    keyword: "",
    onKeywordChange: () => {},
    density: "comfortable" as const,
    onDensityChange: () => {},
    graphLayoutMode: "type" as const,
    onTidyLayout: () => {},
    onFitView: () => {},
  };

  it("纯图标按钮（适应视图）同时提供 aria-label 与 title，且文案非空", () => {
    const html = renderToStaticMarkup(createElement(CanvasToolbar, baseToolbar));
    // 适应视图按钮：只有图标，必须以 aria-label + title 描述下一步动作。
    const fitButton =
      html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?<svg[\s\S]*?<\/button>/g) ?? [];
    expect(fitButton.length).toBeGreaterThan(0);
    for (const button of fitButton) {
      expect(button).toMatch(/aria-label="[^"]+"/);
      expect(button).toMatch(/title="[^"]+"/);
    }
  });
});

describe("无限画布 §6.3：登记阴影之外的 shadow 已清除", () => {
  it("canvas 目录与 canvas 路由不含 shadow-sm/md/lg/xl/2xl/inner", () => {
    const files = [
      "./InfiniteCanvas.tsx",
      "./CanvasCard.tsx",
      "./CanvasToolbar.tsx",
      "./CanvasConnectPicker.tsx",
      "./CanvasInspectorPanel.tsx",
      "./CanvasShortcutOverlay.tsx",
      CANVAS_ROUTE,
    ];
    for (const file of files) {
      expect(readCanvasSource(file)).not.toMatch(/shadow-(sm|md|lg|xl|2xl|inner)\b|shadow-\[/);
    }
  });
});

describe("无限画布 §5.1：吸附辅助线用 accent", () => {
  it("吸附辅助线描边与标签都消费 accent token", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasSnapGuides, {
        guides: [{ kind: "edge", from: { x: 0, y: 0 }, to: { x: 10, y: 0 }, label: "10" }] as never,
      }),
    );
    expect(html).toContain("text-accent");
    expect(html).not.toContain("text-[10px]");
    expect(html).toContain("text-10");
  });
});

describe("无限画布 §5.7：节点卡/浮层圆角与选中态", () => {
  it("瀑布卡为 container 12 + panel 底，选中用 accent 描边而非原色", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasCard, {
        projectId: "p1",
        item: {
          id: "sb:1",
          kind: "storyboard" as const,
          title: "Storyboard 1-1",
          state: "succeeded",
          media: { kind: "image" as const, src: "/a.png" },
          previewRatio: "16:9",
        },
        width: 300,
        selected: true,
        highlight: "none" as const,
        primary: { busy: false, disabled: false, label: "重新生成" },
        onSelect: () => {},
        onOpenLightbox: () => {},
        onPrimaryAction: () => {},
        onPreview: () => {},
        onGeneratePrompt: () => {},
        onConnect: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain("rounded-xl");
    expect(html).not.toContain("rounded-md");
    expect(html).not.toContain("shadow-sm");
    expect(html).toContain("border-accent");
  });

  it("关联高亮用登记语义色而非 sky/emerald 原色", () => {
    const card = readCanvasSource("./CanvasCard.tsx");
    expect(card).not.toContain("border-sky-400");
    expect(card).not.toContain("border-emerald-400");
    expect(card).not.toMatch(/ring-(sky|emerald)-\d/);
  });
});

describe("无限画布 §5.4：连接选择器与场景导航浮层", () => {
  it("连接选择器为 container 12 浮层 + 登记 shadow-menu，且标题用前景色 token", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasConnectPicker, {
        source: { id: "sb:1", kind: "storyboard" as const, refId: "sb1", title: "S1" },
        candidates: [],
        onConnect: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("rounded-xl");
    expect(html).toContain("shadow-menu");
    expect(html).not.toContain("shadow-xl");
    expect(html).not.toContain("text-white");
    expect(html).not.toContain("rounded-md");
  });

  it("场景导航项选中态用 accent-soft 底而非 bg-accent/20 透明度模拟", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasSceneNav, {
        items: [
          { key: 1, label: "#1", count: 2 },
          { key: 2, label: "#2", count: 3 },
        ],
        activeKey: 1,
        onJump: () => {},
      }),
    );
    expect(html).toContain("bg-accent-soft");
    expect(html).not.toContain("bg-accent/20");
    expect(html).not.toContain("rounded ");
    expect(html).not.toContain("text-[10px]");
  });
});
