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
    expect(panel).toContain("onGeneratePrompts={() => runPrompt(selectedPromptIds)}");
    expect(panel).toContain("replaceAll(promptUngenerated)");
    expect(panel).toContain("replaceAll(videoUngenerated)");
    // Video generation routes through a confirm gate (overwrite protection).
    expect(panel).toContain("onGenerateVideos={() => runVideos(selectedVideoIds)}");
  });

  it("surfaces track prompt batch failures and invalidates tasks", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("/* ── shared bits"),
    );

    expect(panel).toContain("summary.failures.map(failureMessage)");
    expect(panel).toContain("invalidateTaskSubmissionQueries(queryClient, projectId");
  });

  it("builds tracks automatically — no manual build-tracks button or mutation", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("/* ── shared bits"),
    );

    // The title row stays, but the manual "build tracks" action is gone:
    // storyboards project into tracks server-side the moment they're written.
    expect(panel).toContain(
      '<h2 className="text-sm font-medium text-fg-heading">{t.videoTracks}</h2>',
    );
    expect(panel).not.toContain("t.buildTracks");
    expect(panel).not.toContain("build.mutate()");
    expect(panel).not.toContain('method: "POST",\n        json: { scriptEpisodeId: episodeId }');
  });

  it("regression: video track prompts and references show named mentions instead of ids（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("/* ── shared bits"),
    );

    expect(panel).toContain("trackReferences: TrackReference[];");
    expect(panel).toContain("const assetCatalog = buildAssetMentionCatalog(");
    expect(panel).toContain("<AssetMentionText text={track.prompt} catalog={assetCatalog} />");
    expect(panel).toContain("<TrackReferenceMentionChips");
    expect(panel).toContain("model={track.model}");
  });
});
