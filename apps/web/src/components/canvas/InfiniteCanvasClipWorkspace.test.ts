import { readFileSync } from "node:fs";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  TRACK_ASPECT_SOURCE_BADGES,
  TrackAspectBadge,
  buildPromptGenerationRequest,
} from "./InfiniteCanvas";

const source = readFileSync(new URL("./InfiniteCanvas.tsx", import.meta.url), "utf8");

describe("promo clip canvas aspect columns", () => {
  it("renders separate landscape and portrait track columns", () => {
    expect(source).toContain('data-testid="canvas-track-column-16-9"');
    expect(source).toContain('data-testid="canvas-track-column-9-16"');
    expect(source).toContain("16:9");
    expect(source).toContain("9:16");
  });

  it("uses each real track row aspect when laying out canvas nodes", () => {
    expect(source).toContain("aspectRatio");
    expect(source).toContain("trackAspectColumn");
  });
});

describe("track aspect source badges", () => {
  const sources = ["request", "track", "project", "default"] as const;

  it("renders the current aspect and lookup source for every resolver layer", () => {
    const lookupDepths = { request: 1, track: 2, project: 3, default: 4 } as const;
    for (const source of sources) {
      const html = renderToStaticMarkup(
        createElement(TrackAspectBadge, { aspect: "9:16", source }),
      );
      expect(html).toContain('data-testid="track-aspect-badge"');
      expect(html).toContain(`data-aspect-source="${source}"`);
      expect(html).toContain(`data-aspect-lookup-depth="${lookupDepths[source]}"`);
      const label =
        DICTIONARIES.en[TRACK_ASPECT_SOURCE_BADGES[source] as keyof typeof DICTIONARIES.en];
      expect(html).toContain(`9:16 · ${label} · ${lookupDepths[source]}`);
    }
  });

  it("keeps the badge source set exactly equal to resolveTrackAspect's source union", () => {
    type BadgeSource = keyof typeof TRACK_ASPECT_SOURCE_BADGES;
    type ExactSourceSet = [
      Exclude<BadgeSource, TrackAspectSource>,
      Exclude<TrackAspectSource, BadgeSource>,
    ] extends [never, never]
      ? true
      : false;
    const exactSourceSet: ExactSourceSet = true;

    expect(exactSourceSet).toBe(true);
    expect(Object.keys(TRACK_ASPECT_SOURCE_BADGES).sort()).toEqual([...sources].sort());
  });
});

describe("canvas prompt regeneration entrypoint", () => {
  it("uses the canonical prompt endpoint and standard prompt_generation mode for a track node", () => {
    const request = buildPromptGenerationRequest("project-1", {
      kind: "track",
      refId: "track-1",
      prompt: "edited track prompt",
    });

    expect(request.path).toBe("/api/projects/project-1/prompts/generate");
    expect(request.init).toEqual({
      method: "POST",
      json: {
        target: { kind: "video_track", id: "track-1" },
        mode: "regenerate",
      },
    });
  });

  it("keeps the page free of prompt templates and routes the inspector action through the helper", () => {
    expect(source).toContain("buildPromptGenerationRequest(projectId, node)");
    expect(source).toContain("onClick={onGeneratePrompt}");
    expect(source).not.toContain("professional comic storyboard image prompt generator");
  });
});
