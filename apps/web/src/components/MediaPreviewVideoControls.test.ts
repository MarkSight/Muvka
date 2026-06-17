import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("MediaPreview video controls", () => {
  it("uses custom video controls and loads enough data for a stable thumbnail", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./MediaPreview.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function VideoPreview");
    expect(source).toContain("<Play size={12} />");
    expect(source).toContain("<Pause size={12} />");
    expect(source).toContain('type="range"');
    expect(source).toContain("e.stopPropagation()");
    expect(source).toContain('preload="metadata"');
    expect(source).toContain("onLoadedData");
    expect(source).toContain("onCanPlay");
    expect(source).not.toContain("controls={!onClick}");
    expect(source).not.toContain("autoPlay");
    expect(source).not.toContain('preload="none"');
  });

  it("retries failed image and video previews instead of latching a transient error", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./MediaPreview.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("const retryDelayMs");
    expect(source).toContain("setRetryKey((value) => value + 1)");
    expect(source).toContain("urlWithRetryToken");
    expect(source).toContain("clearTimeout");
  });
});
