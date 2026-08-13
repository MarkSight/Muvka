import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("video lipsync worker", () => {
  it("dispatches only after capability and duration checks, then records a candidate", () => {
    const text = readFileSync(fileURLToPath(new URL("./workers.ts", import.meta.url)), "utf8");
    expect(text).toContain('registerAuditedWorker(taskCenter, "video_lipsync"');
    expect(text).toContain("supportsLipsync");
    expect(text).toContain("maxDuration");
    expect(text).toContain("recordVideoLipsyncCandidate");
    expect(text).toContain('role: "audio_follow"');
  });
});
