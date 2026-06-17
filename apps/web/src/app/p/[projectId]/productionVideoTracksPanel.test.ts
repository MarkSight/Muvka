import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("video tracks panel batch controls", () => {
  it("separates prompt and video batch selection/generation", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("/* ── shared bits"),
    );

    expect(panel).toContain("const trackBusy = (tr: Track) =>");
    expect(panel).toContain("isVideoPromptTaskActive(taskRows, tr.id)");
    expect(panel).toContain("isVideoTaskActive(taskRows, tr.id)");
    expect(panel).toContain("const promptUngenerated = tracks");
    expect(panel).toContain(".filter((tr) => !tr.prompt && !trackBusy(tr))");
    expect(panel).toContain("const videoUngenerated = tracks");
    expect(panel).toContain(
      ".filter((tr) => tr.prompt && !tr.selectedCandidateId && !trackBusy(tr))",
    );
    expect(panel).toContain("const selectedPromptIds = tracks");
    expect(panel).toContain("const selectedVideoIds = tracks");
    expect(panel).toContain("onGeneratePrompts={() => generatePrompt.mutate(selectedPromptIds)}");
    expect(panel).toContain("onGenerateVideos={() => generate.mutate(selectedVideoIds)}");
  });

  it("places the build-tracks action in the video track title row", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("/* ── shared bits"),
    );

    expect(panel).toContain('className="flex items-center gap-2"');
    expect(panel).toContain('<h2 className="text-sm font-medium text-white">{t.videoTracks}</h2>');
    expect(panel).toContain('className="btn ml-auto"');
  });
});
