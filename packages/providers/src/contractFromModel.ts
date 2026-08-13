import { type InputContract, InputContractSchema, type ModelDef } from "@markartland/shared";

/**
 * Derive an InputContract from an existing declarative ModelDef. The capability
 * fields a provider already declares (image `modes`, video `promptFormat` /
 * `maxReferenceImages` / `supportsAudio`, tts `voices`) ARE the contract — this
 * just reshapes them into the role→field form the projector consumes, keeping
 * the wire format the workers already use (`prompt`, `images`, `duration`).
 *
 * No new per-provider data to author: one deriver covers every builtin and any
 * future declarative provider.
 */
export function inputContractFromModel(model: ModelDef): InputContract {
  switch (model.kind) {
    case "image": {
      // capacity for identity references follows the declared modes
      const max = model.modes.includes("multi_reference")
        ? 8
        : model.modes.includes("single_image")
          ? 1
          : 0;
      return InputContractSchema.parse({
        kind: "image",
        slots:
          max > 0 ? [{ role: "identity_ref", min: 0, max, field: "images", as: "url_array" }] : [],
        // D-017: single derivation point for the negative-prompt payload key.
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
        // D-017: mirror of the image branch — same single derivation point.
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
  }
}
