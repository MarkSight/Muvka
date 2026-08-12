import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("candidate backfill route", () => {
  it("uses the project-scoped command and exposes the no-compute contract", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain("backfillCandidate");
    expect(text).toContain("sourceCandidateId");
    expect(text).toContain("requireProject");
    expect(text).toContain("result.code");
  });
});
