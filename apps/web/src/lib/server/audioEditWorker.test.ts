import { describe, expect, it } from "vitest";
import { decodeTtsLineFingerprint, encodeTtsLineFingerprint } from "./shotDialogueTimeline";

describe("dialogue fingerprint decoding", () => {
  it("preserves encoded facts and rejects malformed or incomplete fingerprints", () => {
    const fact = {
      taskId: "task",
      lineId: "line",
      speaker: "speaker",
      text: "hello",
      voiceProfileId: "voice",
      anchorSha256: "hash",
      anchorTranscript: "anchor",
      model: "model",
      startMs: 0,
      endMs: 120,
      edit: { editHash: "edit" },
    };
    expect(decodeTtsLineFingerprint(encodeTtsLineFingerprint(fact))).toEqual(fact);
    expect(decodeTtsLineFingerprint("tts-line:{")).toBeNull();
    expect(decodeTtsLineFingerprint('tts-line:{"taskId":"task"}')).toBeNull();
    expect(decodeTtsLineFingerprint("tts-premix:task")).toBeNull();
  });
});
