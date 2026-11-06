/**
 * 精修能力解析（D-704）：fail-closed，不猜测能力。
 * 解析链 `resolveJobProvider` 在这里替换成可控桩；工作流 JSON 走真实内存库，探测走真实 `analyzeComfyWorkflow`。
 */
import { join } from "node:path";
import { comfyApiFiles, createDb, runMigrations } from "@muvka/db";
import { LIGHTING_PRESETS, type ModelDef } from "@muvka/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveJobProvider = vi.hoisted(() => vi.fn());
vi.mock("./workers", () => ({ resolveJobProvider }));

import { resolveImageRefineCapabilities } from "./imageRefineCapability";
import { REFINE_MAX_PIXELS, REFINE_UPLOAD_MAX_BYTES, RefineSpecSchema } from "./imageRefineSpec";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function imageModel(over: Record<string, unknown> = {}): ModelDef {
  return {
    kind: "image",
    name: "Img",
    modelName: "img-1",
    modes: ["text", "multi_reference"],
    aspectRatios: ["1:1"],
    supportsNegativePrompt: false,
    promptLanguage: "auto",
    referenceStrengthSupported: false,
    maskEdit: false,
    ...over,
  } as ModelDef;
}

function resolved(model: ModelDef, over: Record<string, unknown> = {}) {
  return {
    def: { id: "p1", transport: "generic_async_job", models: [model] },
    config: {},
    modelName: (model as { modelName: string }).modelName,
    ...over,
  };
}

const comfyModel = imageModel({ modelName: "comfyui-image" });

const editGraph = (channel = "red") => ({
  "10": {
    class_type: "LoadImage",
    inputs: { image: "src.png" },
    _meta: { title: "Edit Source" },
  },
  "11": {
    class_type: "LoadImageMask",
    inputs: { image: "mask.png", channel },
    _meta: { title: "Edit Mask" },
  },
  "12": {
    class_type: "LoadImage",
    inputs: { image: "ref.png" },
    _meta: { title: "Reference" },
  },
  "20": {
    class_type: "CLIPTextEncode",
    inputs: { text: "p", clip: ["1", 0] },
    _meta: { title: "CLIP Text Encode (Positive Prompt)" },
  },
  "30": { class_type: "KSampler", inputs: { seed: 1 }, _meta: { title: "KSampler" } },
  "40": { class_type: "SaveImage", inputs: { images: ["30", 0] }, _meta: { title: "Save" } },
});

function comfyProvider(model: ModelDef, workflowFileId?: string) {
  return resolved(model, {
    def: { id: "comfyui", transport: "comfyui", models: [model] },
    ...(workflowFileId ? { workflowFileId } : {}),
  });
}

describe("resolveImageRefineCapabilities", () => {
  beforeEach(() => {
    resolveJobProvider.mockReset();
  });

  it("没有模型引用时全部不可用 model_not_configured，且不发起解析", () => {
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", null);
    expect(caps.modelRef).toBeNull();
    for (const mode of ["inpaint", "mark_edit", "view_relight"] as const) {
      expect(caps.modes[mode]).toEqual({ available: false, reason: "model_not_configured" });
    }
    expect(resolveJobProvider).not.toHaveBeenCalled();
  });

  it("契约里没有编辑槽位 → inpaint 不可用 mask_edit_unverified；有参考位则另两个模式可用", () => {
    resolveJobProvider.mockReturnValue(resolved(imageModel()));
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1");
    expect(caps.modelRef).toBe("img-1");
    expect(caps.referenceLimit).toBe(8);
    expect(caps.modes.inpaint).toEqual({ available: false, reason: "mask_edit_unverified" });
    expect(caps.modes.mark_edit).toEqual({ available: true, reason: null });
    expect(caps.modes.view_relight).toEqual({ available: true, reason: null });
  });

  it("声明 maskEdit 的模型 inpaint 可用", () => {
    resolveJobProvider.mockReturnValue(resolved(imageModel({ maskEdit: true })));
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1");
    expect(caps.modes.inpaint).toEqual({ available: true, reason: null });
  });

  it("仅文本模型 → mark_edit / view_relight 不可用 reference_slot_missing", () => {
    resolveJobProvider.mockReturnValue(resolved(imageModel({ modes: ["text"], maskEdit: true })));
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1");
    expect(caps.referenceLimit).toBe(0);
    expect(caps.modes.mark_edit).toEqual({ available: false, reason: "reference_slot_missing" });
    expect(caps.modes.view_relight).toEqual({ available: false, reason: "reference_slot_missing" });
    expect(caps.modes.inpaint.available).toBe(true);
  });

  it("未钉工作流的本地图 → inpaint 不可用，即使模型声明了 maskEdit", () => {
    resolveJobProvider.mockReturnValue(
      comfyProvider(imageModel({ modelName: "comfyui-image", maskEdit: true })),
    );
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", "comfyui-image");
    expect(caps.modes.inpaint).toEqual({ available: false, reason: "mask_edit_unverified" });
  });

  it("钉住带编辑槽位工作流的本地图 → inpaint 可用；透明度通道蒙版不识别则不可用", () => {
    const db = makeDb();
    for (const [id, channel] of [
      ["cwf_red", "red"],
      ["cwf_alpha", "alpha"],
    ] as const) {
      db.insert(comfyApiFiles)
        .values({
          id,
          name: id,
          kind: "image",
          json: JSON.stringify(editGraph(channel)),
          status: "ready",
          createdAt: 1,
        })
        .run();
    }
    resolveJobProvider.mockReturnValueOnce(comfyProvider(comfyModel, "cwf_red"));
    expect(
      resolveImageRefineCapabilities(db, "prj_1", "comfyui-image:cwf_red").modes.inpaint,
    ).toEqual({
      available: true,
      reason: null,
    });
    resolveJobProvider.mockReturnValueOnce(comfyProvider(comfyModel, "cwf_alpha"));
    expect(
      resolveImageRefineCapabilities(db, "prj_1", "comfyui-image:cwf_alpha").modes.inpaint,
    ).toEqual({
      available: false,
      reason: "mask_edit_unverified",
    });
  });

  it("钉住的工作流缺失或不是合法 JSON → 全部不可用 model_unresolved", () => {
    const db = makeDb();
    db.insert(comfyApiFiles)
      .values({
        id: "cwf_bad",
        name: "bad",
        kind: "image",
        json: "{not json",
        status: "ready",
        createdAt: 1,
      })
      .run();
    for (const id of ["cwf_missing", "cwf_bad"]) {
      resolveJobProvider.mockReturnValueOnce(comfyProvider(comfyModel, id));
      const caps = resolveImageRefineCapabilities(db, "prj_1", `comfyui-image:${id}`);
      expect(caps.modes.inpaint).toEqual({ available: false, reason: "model_unresolved" });
      expect(caps.modes.mark_edit).toEqual({ available: false, reason: "model_unresolved" });
    }
  });

  it("解析抛错 → 全部不可用 model_unresolved", () => {
    resolveJobProvider.mockImplementation(() => {
      throw new Error("connection_unavailable");
    });
    const caps = resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1");
    expect(caps.referenceLimit).toBe(0);
    for (const mode of ["inpaint", "mark_edit", "view_relight"] as const) {
      expect(caps.modes[mode]).toEqual({ available: false, reason: "model_unresolved" });
    }
  });

  it("解析到的不是请求的模型或不是图片模型 → model_unresolved", () => {
    resolveJobProvider.mockReturnValueOnce(resolved(imageModel({ modelName: "other" })));
    expect(resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1").modes.mark_edit.reason).toBe(
      "model_unresolved",
    );
    resolveJobProvider.mockReturnValueOnce({
      def: { id: "p1", transport: "openai", models: [{ kind: "tts", modelName: "img-1" }] },
      config: {},
      modelName: "img-1",
    });
    expect(resolveImageRefineCapabilities(makeDb(), "prj_1", "img-1").modes.mark_edit.reason).toBe(
      "model_unresolved",
    );
  });
});

describe("RefineSpecSchema", () => {
  it("接受三种模式并补默认值", () => {
    expect(RefineSpecSchema.parse({ mode: "inpaint", prompt: "  红色帽子  " })).toEqual({
      mode: "inpaint",
      prompt: "红色帽子",
      featherPx: 4,
      model: null,
    });
    expect(RefineSpecSchema.parse({ mode: "mark_edit", instruction: "去掉背景里的人" })).toEqual({
      mode: "mark_edit",
      instruction: "去掉背景里的人",
      model: null,
    });
    expect(
      RefineSpecSchema.safeParse({
        mode: "view_relight",
        lighting: { version: 1, preset: "golden_hour", ...LIGHTING_PRESETS.golden_hour },
      }).success,
    ).toBe(true);
  });

  it("拒绝未知模式、跨模式字段、空提示词与越界羽化", () => {
    const bad: unknown[] = [
      { mode: "other", prompt: "x" },
      { mode: "inpaint", prompt: "   " },
      { mode: "inpaint", prompt: "x", featherPx: 33 },
      { mode: "inpaint", prompt: "x", featherPx: 1.5 },
      { mode: "inpaint", prompt: "x", instruction: "y" },
      { mode: "mark_edit", instruction: "x".repeat(2001) },
      { mode: "view_relight" },
    ];
    for (const value of bad) expect(RefineSpecSchema.safeParse(value).success).toBe(false);
  });

  it("常量取设计值", () => {
    expect(REFINE_MAX_PIXELS).toBe(4096 * 4096);
    expect(REFINE_UPLOAD_MAX_BYTES).toBe(32 * 1024 * 1024);
  });
});
