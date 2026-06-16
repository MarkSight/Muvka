import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("MediaCandidateStrip preview behavior", () => {
  it("lets image and video candidates open the host preview", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./MediaCandidateStrip.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("onPreview?: (candidate: MediaCandidate) => void");
    expect(source).toContain(
      "candidate.filePath && onPreview ? () => onPreview(candidate) : undefined",
    );
  });

  it("wires storyboard image candidates to the production lightbox", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeStoryboardsPanel"),
      source.indexOf("interface Track"),
    );

    expect(panel).toContain("onPreview={(candidate) =>");
    expect(panel).toContain("src: candidate.filePath as string");
    expect(panel).toContain("prompt: row.visualPrompt");
  });

  it("wires video track candidates to the production lightbox", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("function VideoTrackBatchToolbar"),
    );

    expect(panel).toContain("onPreview={(candidate) =>");
    expect(panel).toContain('kind: "video"');
    expect(panel).toContain("title: `#${track.order + 1}`");
    expect(panel).toContain("prompt: track.prompt");
  });
});
