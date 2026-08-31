import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { trackPreviewMedia } from "./trackPreviewMedia";

/* Branch table rows 9-10 of docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md. */

const productionSource = readFileSync(
  fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
  "utf8",
);

describe("video track preview media", () => {
  it("row 9: a chosen take survives a later failed regeneration (B1)", () => {
    expect(
      trackPreviewMedia({
        trackState: "failed",
        storyboardImagePath: "storage/images/sb.png",
        result: { filePath: "storage/videos/take.mp4", state: "succeeded" },
      }),
    ).toEqual({ src: "storage/videos/take.mp4", kind: "video", state: "succeeded" });
  });

  it("row 10: a failed track with no take shows no picture at all", () => {
    expect(
      trackPreviewMedia({
        trackState: "failed",
        storyboardImagePath: "storage/images/sb.png",
        result: null,
      }),
    ).toEqual({ src: null, kind: "image", state: "failed" });
  });

  it("still uses the storyboard still-frame while a track is pending (B2)", () => {
    for (const trackState of ["idle", "queued", "generating"]) {
      expect(
        trackPreviewMedia({
          trackState,
          storyboardImagePath: "storage/images/sb.png",
          result: null,
        }),
      ).toEqual({ src: "storage/images/sb.png", kind: "image", state: trackState });
    }
  });

  it("reports the take's own state, not the track's", () => {
    expect(
      trackPreviewMedia({
        trackState: "succeeded",
        storyboardImagePath: null,
        result: { filePath: "storage/videos/take.mp4", state: "failed" },
      }).state,
    ).toBe("failed");
  });
});

describe("production track row wiring (source tripwire)", () => {
  it("feeds src, kind, state and the lightbox entry from one decision", () => {
    expect(productionSource).toContain(
      'import { trackPreviewMedia } from "@/lib/client/trackPreviewMedia"',
    );
    expect(productionSource).toContain("const previewMedia = trackPreviewMedia({");
    expect(productionSource).toContain("src={previewMedia.src}");
    expect(productionSource).toContain("kind={previewMedia.kind}");
    expect(productionSource).toContain("state={previewMedia.state}");
    // the enlarge-on-click entry follows the same src, so a failed track has
    // no misleading picture to open
    expect(productionSource).toContain("previewMedia.src\n                    ? () =>");
  });
});
