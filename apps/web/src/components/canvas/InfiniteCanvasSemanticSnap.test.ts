/**
 * 语义吸附的接线守卫：吸附几何由纯函数算，画布只接结果，并且全局键盘监听只准挂一处。
 *
 * 为什么混用行为与源码断言：吸附判定直接调 `computeSnapGuides`；「哪些 owner 被接进画布」「键盘监听挂了
 * 几次」是装配与生命周期事实，监听挂重了不真敲键盘不易察觉，读源码文本才能钉住。
 * fixture：拖动节点 `x: 104` 与相邻节点左边缘 `100` 差 4 px，`scale` 取 1 时阈值是 8 px（`8 / scale`），
 * 必然产出一条边对齐辅助线。
 * 被扫描文件：`InfiniteCanvas.tsx`，其文件头登记了注释禁区。
 * 守护的契约：`computeSnapGuides`、`CanvasSnapGuides`、`invalidConnectReason`、`findNearestInDirection`、
 * `nextCandidateId`、`resolveLodTier`、`resolveRegenerateFlow` 与节点锚点 `data-canvas-node` 都必须在画布
 * 里出现；`window.addEventListener("keydown")` 全文件只有一处。
 * 来源：`docs/designs/2026-08-12-画布直接操作与语义吸附.md`。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeSnapGuides } from "./canvasSnapping";

describe("InfiniteCanvas semantic snap integration", () => {
  it("executes the pure snap owner before the UI integration", () => {
    expect(
      computeSnapGuides(
        { id: "dragged", x: 104, y: 0, width: 100, height: 80 },
        [{ id: "other", x: 100, y: 0, width: 100, height: 80 }],
        1,
      ),
    ).toHaveLength(1);
  });

  it("wires all semantic owners through InfiniteCanvas", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    for (const token of [
      "computeSnapGuides",
      "CanvasSnapGuides",
      "invalidConnectReason",
      "findNearestInDirection",
      "nextCandidateId",
      "resolveLodTier",
      "resolveRegenerateFlow",
      "data-canvas-node={node.id}",
    ])
      expect(source).toContain(token);
    expect(source.match(/window\.addEventListener\("keydown"/g)).toHaveLength(1);
  });
});
