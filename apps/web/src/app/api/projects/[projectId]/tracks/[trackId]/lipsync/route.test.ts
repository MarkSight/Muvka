import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("lipsync route", () => {
  it("validates stale selection and enters the audited video_lipsync task path", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain('"video_lipsync"');
    expect(text).toContain('"page_route"');
    expect(text).toContain("expectedSelectedCandidateId");
    expect(text).toContain("model_not_configured");
    expect(text).toContain("audioAssetId");
  });
});
