/**
 * 把 provider 已声明的 `ModelDef` 能力字段整理成 `InputContract`，供 `project` 把一次生成意图
 * 投影成具体请求体。
 *
 * 数据通道：builtin / 声明式 provider 的 `ModelDef` → 本模块 → `project`／worker 的编译路径。
 * 规则：不新增按 provider 手写的契约数据，一个派生点覆盖所有 builtin 与后续声明式 provider；
 * 具体字段映射见 `inputContractFromModel`。请求字段名沿用 worker 既有 payload 形状。
 * 边界：只做形状转换，不校验运行时真实能力，也不发请求；`ModelDef` 里没声明的能力一律按默认值
 * 处理（负向提示词为空串、音频为 `false`），不做推断。
 * 契约由 `__tests__/contractFromModel.test.ts` 与 `__tests__/project.test.ts` 锁定。
 */
import { type InputContract, InputContractSchema, type ModelDef } from "@muvka/shared";

/**
 * 从声明式 `ModelDef` 推导 `InputContract`（D-017）。
 *
 * 各 kind 的规则与默认值来源：
 * - `image`：参考图容量跟 `modes` 走——`multi_reference` 按 8 张、`single_image` 按 1 张、
 *   只有 `text` 则不给槽位（0 张）；`maskEdit` 为真另加 `edit_source` / `edit_mask` 两个必填槽位；
 * - `video`：参考图容量取 `maxReferenceImages`，下限夹到 1；`supportsLipsync` 为真时补
 *   `audio_follow` 槽位；`supportsAudio` 为真映射成 `audio: "optional"`（跟随请求），否则
 *   `false`——这个派生点不会产出 `true`（恒开）；`promptFormat` 原样透传；
 * - `tts`：固定两个必填槽位（文本、voice id），与 `voices` 声明无关；
 * - `text`：最小契约，无槽位、负向提示词固定空串。
 * 结果过 `InputContractSchema.parse`，非法组合在这里直接抛错，不会流到投影层。纯函数，无 IO。
 */
export function inputContractFromModel(model: ModelDef): InputContract {
  switch (model.kind) {
    case "image": {
      // 身份参考图容量跟 modes 声明走。
      const max = model.modes.includes("multi_reference")
        ? 8
        : model.modes.includes("single_image")
          ? 1
          : 0;
      return InputContractSchema.parse({
        kind: "image",
        slots: [
          ...(max > 0
            ? [{ role: "identity_ref", min: 0, max, field: "images", as: "url_array" as const }]
            : []),
          // D-704：只有模型显式声明 maskEdit 才产出编辑槽位，未声明不推断。
          ...(model.maskEdit
            ? [
                {
                  role: "edit_source",
                  required: true,
                  min: 1,
                  max: 1,
                  field: "image",
                  as: "url" as const,
                },
                {
                  role: "edit_mask",
                  required: true,
                  min: 1,
                  max: 1,
                  field: "mask",
                  as: "url" as const,
                },
              ]
            : []),
        ],
        // D-017：负向提示词 payload 键只在这里派生，空串表示该模型没有负向槽位。
        scalarFields: model.supportsNegativePrompt ? { negative: "negative" } : { negative: "" },
      });
    }
    case "video": {
      const max = Math.max(model.maxReferenceImages, 1);
      return InputContractSchema.parse({
        kind: "video",
        promptFormat: model.promptFormat,
        slots: [
          { role: "identity_ref", min: 0, max, field: "images", as: "url_array" },
          ...(model.supportsLipsync
            ? [{ role: "audio_follow", min: 1, max: 1, field: "audio", as: "url" as const }]
            : []),
        ],
        audio: model.supportsAudio ? "optional" : false,
        // D-017：与 image 分支同源，仍是同一个派生点。
        scalarFields: model.supportsNegativePrompt ? { negative: "negative" } : { negative: "" },
      });
    }
    case "tts": {
      return InputContractSchema.parse({
        kind: "tts",
        slots: [
          { role: "voice_text", required: true, min: 1, max: 1, field: "input", as: "string" },
          { role: "voice_id", required: true, min: 1, max: 1, field: "voice", as: "string" },
        ],
      });
    }
    case "text":
      return InputContractSchema.parse({ kind: "text" });
    case "transcription":
      return InputContractSchema.parse({ kind: "transcription" });
  }
}
