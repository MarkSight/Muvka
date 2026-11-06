/**
 * 画布「指令改图」改投精修路由（D-709 / D-716）：选中候选的挑选、标记重绘请求体，以及
 * `InfiniteCanvas.tsx` 不再调用已退役的旧改图路由（源码 tripwire：该调用只存在于 JSX 与 mutation 里，
 * SSR 搭不出真实画布数据）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildMarkEditForm, refineEditCandidate } from "./CanvasCandidateDetails";

const canvasSource = readFileSync(
  fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
  "utf8",
);

const base = { filePath: "storage/a.png", state: "succeeded", mediaKind: "image" as const };

describe("refineEditCandidate", () => {
  it("取当前选中且成功、有文件的图片候选；没有则 null", () => {
    expect(
      refineEditCandidate([
        { id: "c1", ...base },
        { id: "c2", ...base, selected: true },
      ])?.id,
    ).toBe("c2");
    expect(refineEditCandidate([{ id: "c1", ...base }])).toBeNull();
    expect(refineEditCandidate([{ id: "c1", ...base, selected: true, filePath: null }])).toBeNull();
    expect(
      refineEditCandidate([{ id: "c1", ...base, selected: true, state: "failed" }]),
    ).toBeNull();
    expect(refineEditCandidate(undefined)).toBeNull();
  });
});

describe("buildMarkEditForm", () => {
  it("spec 只含标记重绘模式、说明与模型，不带蒙版或标记层文件", () => {
    const form = buildMarkEditForm("把手改成握拳", "prov::m1");
    expect(JSON.parse(String(form.get("spec")))).toEqual({
      mode: "mark_edit",
      instruction: "把手改成握拳",
      model: "prov::m1",
    });
    expect([...form.keys()]).toEqual(["spec"]);
    expect(JSON.parse(String(buildMarkEditForm("x", null).get("spec"))).model).toBeNull();
  });
});

describe("InfiniteCanvas 指令改图接线（源码 tripwire）", () => {
  it("不再调用已退役的旧改图路由，改投选中候选的 refine 路由", () => {
    expect(canvasSource).not.toContain(["canvas", "edit"].join("/"));
    expect(canvasSource).toContain("/refine`");
    expect(canvasSource).toContain("buildMarkEditForm(");
    expect(canvasSource).toContain("refineEditCandidate(");
  });
});
