import {
  ImageModelDefSchema,
  TextModelDefSchema,
  TtsModelDefSchema,
  VideoModelDefSchema,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { inputContractFromModel } from "../contractFromModel";

// D-017：`inputContractFromModel` 是 `scalarFields.negative` 的唯一派生点。
// 派生自模型已声明的能力字段，不新增按 provider 手写数据。

describe("D-017 inputContractFromModel 契约派生", () => {
  it("image 模型：supportsNegativePrompt=true → negative 非空；false → 空串", () => {
    const withNegative = inputContractFromModel(
      ImageModelDefSchema.parse({
        kind: "image",
        name: "x",
        modelName: "x",
        modes: ["text"],
        aspectRatios: ["1:1"],
        supportsNegativePrompt: true,
      }),
    );
    expect(withNegative.kind).toBe("image");
    expect(withNegative.scalarFields.negative).toBe("negative");

    const without = inputContractFromModel(
      ImageModelDefSchema.parse({
        kind: "image",
        name: "y",
        modelName: "y",
        modes: ["text"],
        aspectRatios: ["1:1"],
      }),
    );
    expect(without.scalarFields.negative).toBe("");
  });

  it("image 模型 identity_ref 槽位容量跟随 modes 声明", () => {
    const multi = inputContractFromModel(
      ImageModelDefSchema.parse({
        kind: "image",
        name: "x",
        modelName: "x",
        modes: ["text", "multi_reference"],
        aspectRatios: ["1:1"],
      }),
    );
    expect(multi.slots).toMatchObject([
      { role: "identity_ref", min: 0, max: 8, field: "images", as: "url_array" },
    ]);

    const single = inputContractFromModel(
      ImageModelDefSchema.parse({
        kind: "image",
        name: "y",
        modelName: "y",
        modes: ["text", "single_image"],
        aspectRatios: ["1:1"],
      }),
    );
    expect(single.slots).toMatchObject([
      { role: "identity_ref", min: 0, max: 1, field: "images", as: "url_array" },
    ]);

    const none = inputContractFromModel(
      ImageModelDefSchema.parse({
        kind: "image",
        name: "z",
        modelName: "z",
        modes: ["text"],
        aspectRatios: ["1:1"],
      }),
    );
    expect(none.slots).toEqual([]);
  });

  it("video 模型：negative 派生镜像 image 分支；audio 三态跟随 supportsAudio", () => {
    const contract = inputContractFromModel(
      VideoModelDefSchema.parse({
        kind: "video",
        name: "v",
        modelName: "v",
        promptFormat: "first_frame",
        maxReferenceImages: 3,
        supportsAudio: true,
        durations: [5],
        resolutions: ["720p"],
        supportsNegativePrompt: true,
      }),
    );
    expect(contract.kind).toBe("video");
    expect(contract.scalarFields.negative).toBe("negative");
    expect(contract.audio).toBe("optional");
    expect(contract.slots).toMatchObject([
      { role: "identity_ref", min: 0, max: 3, field: "images", as: "url_array" },
    ]);
  });

  it("video 模型：未声明 negative/audio → 空串 / false；maxReferenceImages 至少为 1", () => {
    const contract = inputContractFromModel(
      VideoModelDefSchema.parse({
        kind: "video",
        name: "v2",
        modelName: "v2",
        promptFormat: "first_frame",
        durations: [5],
        resolutions: ["720p"],
      }),
    );
    expect(contract.scalarFields.negative).toBe("");
    expect(contract.audio).toBe(false);
    expect(contract.slots).toMatchObject([
      { role: "identity_ref", min: 0, max: 1, field: "images", as: "url_array" },
    ]);
  });

  it("tts 模型：产出 voice_text/voice_id 槽位，不涉及 negative", () => {
    const contract = inputContractFromModel(
      TtsModelDefSchema.parse({
        kind: "tts",
        name: "t",
        modelName: "t",
        voices: [{ title: "A", voiceId: "a" }],
      }),
    );
    expect(contract.kind).toBe("tts");
    expect(contract.slots).toContainEqual(
      expect.objectContaining({ role: "voice_text", field: "input", as: "string" }),
    );
    expect(contract.slots).toContainEqual(
      expect.objectContaining({ role: "voice_id", field: "voice", as: "string" }),
    );
  });

  it("text 模型：最小契约，无 slots 无 negative", () => {
    const contract = inputContractFromModel(
      TextModelDefSchema.parse({ kind: "text", name: "txt", modelName: "txt" }),
    );
    expect(contract.kind).toBe("text");
    expect(contract.slots).toEqual([]);
    expect(contract.scalarFields.negative).toBe("");
  });
});

describe("D-704 maskEdit 派生编辑槽位", () => {
  const base = { kind: "image", name: "m", modelName: "m", aspectRatios: ["1:1"] } as const;

  it("maskEdit: true 追加 edit_source / edit_mask 两个必填槽位，identity_ref 规则不变", () => {
    const contract = inputContractFromModel(
      ImageModelDefSchema.parse({ ...base, modes: ["single_image"], maskEdit: true }),
    );
    expect(contract.slots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "identity_ref", max: 1, field: "images" }),
        expect.objectContaining({
          role: "edit_source",
          required: true,
          min: 1,
          max: 1,
          field: "image",
          as: "url",
        }),
        expect.objectContaining({
          role: "edit_mask",
          required: true,
          min: 1,
          max: 1,
          field: "mask",
          as: "url",
        }),
      ]),
    );
    expect(contract.slots).toHaveLength(3);
  });

  it("未声明 maskEdit 不产出编辑槽位", () => {
    const contract = inputContractFromModel(
      ImageModelDefSchema.parse({ ...base, modes: ["multi_reference"] }),
    );
    expect(contract.slots.map((s) => s.role)).toEqual(["identity_ref"]);
  });
});
