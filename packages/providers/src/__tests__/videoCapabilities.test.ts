import { describe, expect, it } from "vitest";
import { inputContractFromModel } from "../contractFromModel";

describe("video capability contracts", () => {
  const base = {
    kind: "video" as const,
    name: "Lipsync test model",
    modelName: "lipsync-test",
    promptFormat: "first_frame" as const,
    maxReferenceImages: 2,
    supportsAudio: false,
    supportsMultiKeyframe: false,
    supportsNegativePrompt: false,
    promptLanguage: "auto" as const,
    referenceStrengthSupported: false,
    durations: [5],
    resolutions: ["720p"],
  };

  it("adds the audio-follow slot only for lipsync-capable models", () => {
    const withoutLipsync = inputContractFromModel({ ...base, supportsLipsync: false });
    const withLipsync = inputContractFromModel({ ...base, supportsLipsync: true });

    expect(withoutLipsync.slots.map((slot) => slot.role)).not.toContain("audio_follow");
    expect(withLipsync.slots.map((slot) => slot.role)).toContain("audio_follow");
    expect(withLipsync.slots.find((slot) => slot.role === "audio_follow")).toMatchObject({
      field: "audio",
      min: 1,
      max: 1,
    });
  });
});
