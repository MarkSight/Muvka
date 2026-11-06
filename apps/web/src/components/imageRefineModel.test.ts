import { LIGHTING_PRESETS } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  type RefineOptions,
  availableRefineModes,
  buildGridSplitBody,
  buildRefineSpec,
  canSubmitRefine,
  defaultGridLayout,
  lightingWithEdit,
  lightingWithPreset,
  maskAlphaToGray,
  needsWholeImageNote,
  pointerToImagePoint,
  refineSubmitLabelKey,
  refineViewState,
} from "./imageRefineModel";

const ready = (over: Partial<RefineOptions["capabilities"]["modes"]> = {}): RefineOptions => ({
  source: { ready: true, reason: null, width: 1024, height: 768 },
  capabilities: {
    modelRef: "p::m",
    referenceLimit: 2,
    modes: {
      inpaint: { available: false, reason: "mask_edit_unverified" },
      mark_edit: { available: true, reason: null },
      view_relight: { available: true, reason: null },
      ...over,
    },
  },
  gridSplit: { available: true },
});

describe("精修对话框模型", () => {
  it("只渲染可用模式，宫格切分只看来源就绪", () => {
    expect(availableRefineModes(ready())).toEqual(["mark_edit", "view_relight", "grid_split"]);
    expect(availableRefineModes(ready({ inpaint: { available: true, reason: null } }))).toContain(
      "inpaint",
    );
  });

  it("来源不可用时所有模式禁用并给出来源原因", () => {
    const options: RefineOptions = {
      ...ready(),
      source: { ready: false, reason: "refine_source_not_ready", width: null, height: null },
      gridSplit: { available: false },
    };
    expect(availableRefineModes(options)).toEqual([]);
    expect(refineViewState(options)).toEqual({
      kind: "source_unavailable",
      reason: "refine_source_not_ready",
    });
  });

  it("加载中、无可用模式、可用三种视图状态", () => {
    expect(refineViewState(undefined)).toEqual({ kind: "loading" });
    const none: RefineOptions = {
      ...ready({
        mark_edit: { available: false, reason: "model_unresolved" },
        view_relight: { available: false, reason: "model_unresolved" },
      }),
      gridSplit: { available: false },
    };
    expect(refineViewState(none)).toEqual({ kind: "no_capable_model" });
    expect(refineViewState(ready())).toEqual({
      kind: "ready",
      modes: ["mark_edit", "view_relight", "grid_split"],
    });
  });

  it("主按钮文案键带宾语，整图重出说明只属于标记重绘与光影", () => {
    expect(refineSubmitLabelKey("inpaint")).toBe("refineSubmitInpaint");
    expect(refineSubmitLabelKey("mark_edit")).toBe("refineSubmitMarkEdit");
    expect(refineSubmitLabelKey("view_relight")).toBe("refineSubmitRelight");
    expect(refineSubmitLabelKey("grid_split")).toBe("gridSplitSubmit");
    expect(needsWholeImageNote("mark_edit")).toBe(true);
    expect(needsWholeImageNote("view_relight")).toBe(true);
    expect(needsWholeImageNote("inpaint")).toBe(false);
    expect(needsWholeImageNote("grid_split")).toBe(false);
  });

  it("提交条件：局部重绘要提示词与蒙版，标记重绘要说明，宫格要至少一格指派", () => {
    const base = {
      prompt: "",
      instruction: "",
      hasMask: false,
      gridAssigned: 0,
      submitting: false,
    };
    expect(canSubmitRefine("inpaint", { ...base, prompt: "x" })).toBe(false);
    expect(canSubmitRefine("inpaint", { ...base, prompt: "x", hasMask: true })).toBe(true);
    expect(canSubmitRefine("inpaint", { ...base, prompt: "  ", hasMask: true })).toBe(false);
    expect(canSubmitRefine("mark_edit", base)).toBe(false);
    expect(canSubmitRefine("mark_edit", { ...base, instruction: "去掉水印" })).toBe(true);
    expect(canSubmitRefine("view_relight", base)).toBe(true);
    expect(canSubmitRefine("grid_split", base)).toBe(false);
    expect(canSubmitRefine("grid_split", { ...base, gridAssigned: 2 })).toBe(true);
    expect(canSubmitRefine("view_relight", { ...base, submitting: true })).toBe(false);
  });

  it("spec 与受理路由 RefineSpecSchema 同形，跨模式字段不外泄", () => {
    const lighting = lightingWithPreset("golden_hour");
    expect(
      buildRefineSpec("inpaint", {
        prompt: " 换成红色 ",
        instruction: "ignored",
        featherPx: 6,
        lighting,
        model: "p::m",
      }),
    ).toEqual({ mode: "inpaint", prompt: "换成红色", featherPx: 6, model: "p::m" });
    expect(
      buildRefineSpec("mark_edit", {
        prompt: "",
        instruction: " 去掉标记处文字 ",
        featherPx: 4,
        lighting,
        model: null,
      }),
    ).toEqual({ mode: "mark_edit", instruction: "去掉标记处文字", model: null });
    expect(
      buildRefineSpec("view_relight", {
        prompt: "",
        instruction: "",
        featherPx: 4,
        lighting,
        model: null,
      }),
    ).toEqual({ mode: "view_relight", lighting, model: null });
  });

  it("蒙版导出：有笔迹处为白，其余为黑，且不透明", () => {
    const rgba = new Uint8ClampedArray([255, 59, 92, 200, 0, 0, 0, 0]);
    expect(Array.from(maskAlphaToGray(rgba))).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
  });

  it("指针坐标按原图像素换算（显示缩放后仍落在原图尺寸内）", () => {
    const rect = { left: 10, top: 20, width: 512, height: 384 };
    expect(pointerToImagePoint(10 + 256, 20 + 192, rect, 1024, 768)).toEqual({ x: 512, y: 384 });
    expect(pointerToImagePoint(-50, 9999, rect, 1024, 768)).toEqual({ x: 0, y: 768 });
  });

  it("光影：选预设填满字段，手调后预设变 custom", () => {
    const preset = lightingWithPreset("golden_hour");
    expect(preset.preset).toBe("golden_hour");
    expect(preset.colorTempK).toBe(LIGHTING_PRESETS.golden_hour.colorTempK);
    const edited = lightingWithEdit(preset, { contrast: "high" });
    expect(edited.preset).toBe("custom");
    expect(edited.contrast).toBe("high");
    expect(edited.key).toEqual(preset.key);
  });

  it("宫格请求体：只带已指派的格子，新建衍生带基础资产与名称", () => {
    const body = buildGridSplitBody(
      defaultGridLayout("2x2"),
      {
        "0:0": { destination: "storyboard:s1", newName: "", adopt: true },
        "0:1": { destination: "", newName: "", adopt: false },
        "1:0": { destination: "new:expression", newName: " 微笑 ", adopt: false },
        "1:1": { destination: "new:pose", newName: "  ", adopt: false },
      },
      "base1",
    );
    expect(body.layout.rows).toBe(2);
    expect(body.assignments).toEqual([
      {
        cell: { row: 0, col: 0 },
        destination: { kind: "storyboard", id: "s1" },
        adopt: true,
      },
      {
        cell: { row: 1, col: 0 },
        destination: {
          kind: "new_derived",
          baseAssetId: "base1",
          derivedKind: "expression",
          name: "微笑",
        },
        adopt: false,
      },
    ]);
  });
});
