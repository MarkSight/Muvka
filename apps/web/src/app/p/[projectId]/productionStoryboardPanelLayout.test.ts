import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function storyboardTableSource(): string {
  const source = readFileSync(
    fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
    "utf8",
  );
  // The merged storyboard surface spans from EpisodeStoryboardTable up to the
  // next top-level declaration (the video-track interfaces).
  return source.slice(
    source.indexOf("function EpisodeStoryboardTable"),
    source.indexOf("interface Track"),
  );
}

describe("merged storyboard table", () => {
  it("renders the structured shot table layout", () => {
    const table = storyboardTableSource();
    expect(table).toContain("<table");
    expect(table).toContain("{t.visualPrompt}");
    expect(table).toContain("{t.shotSize}");
  });

  it("exposes the storyboard panel operations inline on the table rows", () => {
    const table = storyboardTableSource();
    // Batch toolbar with independent image/audio "select ungenerated" sets.
    expect(table).toContain("<StoryboardBatchToolbar");
    expect(table).toContain("const imageUngenerated = rows");
    expect(table).toContain("const audioUngenerated = rows");
    expect(table).toContain('type="checkbox"');
    // Per-row image and audio generation routed through the overwrite-confirm gate.
    expect(table).toContain("runImages([row.id])");
    expect(table).toContain("runAudio([row.id])");
    // Media-candidate pickers for selecting a generated take.
    expect(table).toContain("<MediaCandidateStrip");
    expect(table).toContain("selectCandidate.mutate");
  });

  it("lets storyboard thumbnails open the shared media lightbox", () => {
    const table = storyboardTableSource();
    expect(table).toContain("const [preview, setPreview] = useState<PreviewItem | null>(null)");
    expect(table).toContain("row.imagePath");
    expect(table).toContain("onClick={");
    expect(table).toContain("setPreview({");
    expect(table).toContain("<MediaLightbox");
  });

  it("surfaces live storyboard row writes before the table refetches", () => {
    const table = storyboardTableSource();
    expect(table).toContain("useGenerationStream(`storyboard:${episodeId}`)");
    expect(table).toContain("const storyboardStreamByNum = useGenerationStream");
    expect(table).toContain("const activeStoryboardStream =");
    expect(table).toContain("const storyboardStreamPreview = isStreaming(activeStoryboardStream)");
    expect(table).toContain("formatStoryboardStreamItem(item, index)");
    expect(table).toContain("{storyboardStreamPreview}");
    expect(table.indexOf("{storyboardStreamPreview}")).toBeLessThan(
      table.indexOf("<StoryboardBatchToolbar"),
    );
  });
});
