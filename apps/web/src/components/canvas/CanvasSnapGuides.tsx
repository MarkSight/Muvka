/**
 * 吸附辅助线的 SVG 图层：把 `canvasSnapping.ts` 算出的线画在无限画布上。
 *
 * 坐标系：挂在画布的变换层内（父层已有 translate+scale），所以这里的坐标直接用世界 px；
 *   `strokeWidth` 也是世界 px，会随缩放一起变粗。
 * 为什么是 1×1 的 svg 且 `overflow-visible`：不参与布局计算，线画到尺寸之外也不会被裁掉。
 * 数据通道：只读 `guides`，空数组直接不渲染；`aria-hidden` 表示纯视觉提示，屏幕阅读器不读。
 * 动画：无。
 * 不变量：被 `CanvasVisualContract.test.tsx` 渲染断言：描边与标签必须用登记 token
 *   （`text-accent` 与 `text-10`），不得出现任意值字号类。
 */
import type { SnapGuide } from "./canvasSnapping";

/**
 * 渲染辅助线；间距线用虚线区分，有 `label` 时在中点写间距数值。
 *
 * key 由种类与两端坐标拼出，同一几何位置的线不会重复挂载。
 */
export function CanvasSnapGuides({ guides }: { guides: SnapGuide[] }) {
  if (guides.length === 0) return null;
  return (
    <svg
      data-testid="canvas-snap-guides"
      className="pointer-events-none absolute left-0 top-0 z-20 overflow-visible"
      width={1}
      height={1}
      aria-hidden="true"
    >
      {guides.map((guide) => (
        <g key={[guide.kind, guide.from.x, guide.from.y, guide.to.x, guide.to.y].join(":")}>
          <line
            x1={guide.from.x}
            y1={guide.from.y}
            x2={guide.to.x}
            y2={guide.to.y}
            stroke="currentColor"
            strokeWidth={1.5}
            strokeDasharray={guide.kind === "gap" ? "4 3" : undefined}
            className="text-accent"
          />
          {guide.label && (
            <text
              x={(guide.from.x + guide.to.x) / 2}
              y={(guide.from.y + guide.to.y) / 2}
              className="fill-current text-10 text-accent"
              textAnchor="middle"
            >
              {guide.label}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
