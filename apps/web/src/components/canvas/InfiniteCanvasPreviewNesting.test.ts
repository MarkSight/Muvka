/**
 * 画布媒体预览与交互的回归 tripwire：十个用例把历次修复留下的禁区钉在一处。
 *
 * 为什么用源码断言：这些契约多数是负向约束——媒体不被按钮包裹、没有重复的只读提示词块、不再用原生拖动、
 * 不再引用旧的全局节点高度常量。负向约束在渲染测试里很难穷举，读源码文本能直接把禁区钉住。
 * 切片锚点一律用代码文本（`{lightbox && (`、`{graphNodes.map((node) => {`、`function Inspector`、
 * `function groupMediaCandidates`、`const startDrag =`、`const startConnect =`），不再用 JSX 注释
 * 当锚点：注释是中文正文，改措辞就会让 `indexOf` 返回 -1、切片退化成扫到文件尾。
 * 守护的契约（与 fixlog 逐条对应）：
 *   1. 灯箱关闭层与可交互媒体分层，媒体预览不被按钮包裹；
 *   2. Inspector 提示词只有一个可编辑面（`MentionTextarea`），没有只读副本；来源见
 *      `docs/fixlog/20260622-canvas-prompt-duplicate-display.md`（画布重复提示词复盘）；
 *   3. 画布节点屏蔽原生媒体拖拽、统一走 pointer 入口：
 *      `docs/fixlog/20260621-无限画布拖拽与动作状态修复.md`；
 *   4. Inspector 连接列表只出现一处蓝色资产名组件：
 *      `docs/fixlog/20260622-无限画布资产连接名称显示.md`；
 *   5. 拖动在判定移动阈值前不选中节点、分镜卡不再暴露连线上移/下移控件：
 *      `docs/fixlog/20260629-无限画布拖动误开属性与分镜连接控件.md`；
 *   6. 资产与衍生资产预览不继承项目视频比例：`docs/fixlog/20260623-资产图片比例统一16-9.md`；
 *   7. 端口、边锚点与框选命中用每节点真实几何：
 *      `docs/fixlog/20260629-无限画布资产尺寸与连线定位.md`；
 *   8. 删除确认与任务提交走共享 owner，不得回退到 `window.confirm`。
 * 被扫描文件：`InfiniteCanvas.tsx`，其文件头登记了注释禁区；灯箱归属见
 * `docs/designs/2026-08-12-画布直接操作与语义吸附.md`。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 取 [起始标记, 结束标记) 之间的源码；结束标记找不到时取到文件末尾。
 *
 * 用代码文本当锚点：注释是中文正文，改措辞就会失配，而失配时 `indexOf` 返回 -1，
 * `slice` 会一路取到文件末尾，断言会悄悄变宽。
 */
function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

describe("InfiniteCanvas media previews", () => {
  it("does not wrap media previews in buttons", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).not.toContain('<button type="button" className="block w-full"');
  });

  it("keeps the lightbox close layer separate from interactive media", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const lightbox = sliceBetween(source, "{lightbox && (", "function groupMediaCandidates");

    expect(lightbox).toContain(
      'className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-lightbox)]"',
    );
    expect(lightbox).toContain('className="relative z-10 max-h-full max-w-2xl"');
    expect(lightbox).not.toContain(
      '<button\n          type="button"\n          className="absolute inset-0 z-40 flex items-center',
    );
  });

  it("regression: inspector prompt must have one editable surface without a duplicate read-only block（2026-06-22）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const inspector = source.slice(source.indexOf("function Inspector"));

    expect(inspector).toContain("MentionTextarea");
    expect(inspector).not.toContain("<AssetMentionText");
  });

  it("regression: canvas nodes suppress native media dragging（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const nodes = sliceBetween(
      source,
      "{graphNodes.map((node) => {",
      "{soleNode && closedInspector !== soleNode.id && (",
    );

    expect(nodes).toContain("onDragStart={(event) => event.preventDefault()}");
    expect(nodes).toContain("onPointerDown={(event) => startDrag(event, node.id)}");
    expect(nodes).not.toContain("onMouseDown={(e) => startDrag(e, node.id)}");
  });

  it("regression: Inspector 连接列表复用蓝色资产名称组件（2026-06-22）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source.match(/<CanvasAssetConnectionLabel/g)).toHaveLength(1);
    expect(source).not.toContain("formatAssetLinkLabel");
  });

  it("regression: dragging a node does not select it before click-vs-drag is known（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const startDrag = source.slice(
      source.indexOf("const startDrag ="),
      source.indexOf("const startConnect ="),
    );

    expect(startDrag).toContain("NODE_CLICK_MOVE_THRESHOLD");
    expect(startDrag).toContain("let moved = false");
    expect(startDrag).toContain("const finishClick = () =>");
    expect(startDrag).toContain("if (!moved)");
    expect(startDrag).not.toContain("if (!(selected.has(id) && selected.size > 1))");
  });

  it("regression: storyboard cards do not expose technical link order controls（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const nodes = sliceBetween(
      source,
      "{graphNodes.map((node) => {",
      "{createMenu && nodeById.has(createMenu.sourceId)",
    );

    expect(source).not.toContain("function StoryboardAssetLinks");
    expect(source).not.toContain("storyboard_asset_order");
    expect(nodes).not.toContain("<ArrowDown");
    expect(nodes).not.toContain("onReorder");
  });

  it("regression: asset and derived canvas previews do not inherit the project video ratio（2026-06-23）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('from "@markartland/shared/projectOptions"');
    expect(source).toContain("function nodePreviewRatio");
    expect(source).toContain('node.kind === "asset"');
    expect(source).toContain('node.kind === "derived"');
    expect(source).toContain("assetSheetAspectForType");
    expect(source).toContain("const previewRatio = nodePreviewRatio(node, ratio)");
    expect(source).toContain("ratio={lightbox.ratio}");
  });

  it("regression: canvas ports and hit boxes use per-node geometry after 16:9 asset resizing（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function nodeDimensions");
    expect(source).toContain("const dimensions = nodeDimensions(node, ratio)");
    expect(source).toContain("p.x + dimensions.width >= minX");
    expect(source).toContain("p.y + dimensions.height >= minY");
    expect(source).toContain("p.x + dimensions.width");
    expect(source).toContain("dimensions.height / 2");
    expect(source).not.toContain("const nodeH =");
  });

  it("uses shared confirmation and task submission owners for canvas operations", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('from "@/components/ConfirmDialog"');
    expect(source).toContain('from "@/lib/client/taskSubmission"');
    expect(source).toContain("invalidateTaskSubmissionQueries(queryClient, projectId)");
    expect(source).toContain("t.deleteCanvasNodesBody");
    expect(source).not.toContain("window.confirm");
  });
});
