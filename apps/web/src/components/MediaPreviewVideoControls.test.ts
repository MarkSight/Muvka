import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("MediaPreview video controls", () => {
  it("uses custom video controls instead of browser native controls", () => {
    const source = readFileSync(fileURLToPath(new URL("./MediaPreview.tsx", import.meta.url)), "utf8");

    expect(source).toContain("function VideoPreview");
    expect(source).toContain("<Play size={12} />");
    expect(source).toContain("<Pause size={12} />");
    expect(source).toContain('type="range"');
    expect(source).toContain("e.stopPropagation()");
    expect(source).toContain('preload="none"');
    expect(source).not.toContain("controls={!onClick}");
    expect(source).not.toContain("autoPlay");
    expect(source).not.toContain('preload="metadata"');
  });
});
