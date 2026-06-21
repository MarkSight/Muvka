import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("AssetMentionText", () => {
  it("regression: displays asset mentions as blue @names without exposing internal ids（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AssetMentionText.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("renderAssetMentionParts(text, catalog)");
    expect(source).toContain("text-sky-300");
    expect(source).toContain("@{part.text}");
    expect(source).toContain("title={`@${part.text}`}");
    expect(source).not.toContain("title={part.assetId}");
  });
});
