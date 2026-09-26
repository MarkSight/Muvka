/**
 * T-E02-F03-006 (D-014 / D-015 / D-017): the media frame's presentation
 * contract — frame tiers, overlay density, the seven media states, and the
 * D-002 rule that a failed generation mounts no media element.
 *
 * These assertions are additive to `mediaFailureView.test.ts` (the pure
 * decision function) and `uiOwnerOptimization.test.tsx` (the pre-existing
 * static-render tripwires). They render real markup through
 * `renderToStaticMarkup` so the frame's observable output — not just its
 * source text — is pinned.
 */

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MediaPreview } from "./MediaPreview";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: dicts.en }) };
});

const t = DICTIONARIES.en;

function render(overrides: Partial<Parameters<typeof MediaPreview>[0]> = {}) {
  return renderToStaticMarkup(
    <MediaPreview
      projectId="p"
      src="image.png"
      kind="image"
      ratio="9:16"
      state="succeeded"
      alt="asset"
      {...overrides}
    />,
  );
}

function frameClassesOf(html: string): string[] {
  // The frame is the only element carrying the letterbox background.
  const match = html.match(/class="([^"]*bg-letterbox[^"]*)"/);
  if (!match?.[1]) throw new Error(`no letterbox frame in markup: ${html.slice(0, 400)}`);
  return match[1].split(/\s+/).filter(Boolean);
}

describe("§7.3 frame tiers (D-014)", () => {
  it("defaults to the inner 8px radius so existing callers keep today's geometry", () => {
    // No `frame` prop is the contract every existing caller relies on: the
    // pre-change frame was `rounded-md` (6px) on a caller-supplied box, and
    // §5.1 migrates an in-container media frame to `inner` (8px).
    const classes = frameClassesOf(render());
    expect(classes).toContain("rounded-lg");
    expect(classes).not.toContain("rounded-xl");
    expect(classes).not.toContain("rounded-keycap");
  });

  it("maps each tier to its §7.3 radius (micro 4 / compact 8 / card 8 / stage 12)", () => {
    expect(frameClassesOf(render({ frame: "micro" }))).toContain("rounded-keycap");
    expect(frameClassesOf(render({ frame: "compact" }))).toContain("rounded-lg");
    expect(frameClassesOf(render({ frame: "card" }))).toContain("rounded-lg");
    expect(frameClassesOf(render({ frame: "stage" }))).toContain("rounded-xl");
  });

  it("keeps the frame's letterbox ground and project aspect regardless of tier", () => {
    for (const frame of [undefined, "micro", "compact", "card", "stage"] as const) {
      const html = render(frame ? { frame } : {});
      expect(html).toContain("bg-letterbox");
      expect(html).toContain("aspect-ratio");
    }
  });

  it("keeps `square` viewports at 1:1 exactly as before", () => {
    expect(render({ viewport: "square" })).toContain("aspect-ratio:1");
  });

  it("never renders `object-fill`, and stays `contain` for review tiers", () => {
    for (const frame of ["compact", "card", "stage"] as const) {
      const html = render({ frame });
      expect(html).toContain("object-contain");
      expect(html).not.toContain("object-fill");
    }
  });

  it("still honours an explicit `cover` for non-review surfaces", () => {
    // CreationCandidateCard passes fit="cover" and is frozen; it must keep working.
    expect(render({ fit: "cover" })).toContain("object-cover");
  });
});

describe("§7.8 media states (D-017) — one frame size, no jump", () => {
  it("mounts no media element when the generation failed, even with a src (D-002)", () => {
    const html = render({ state: "failed" });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<audio");
    expect(html).not.toContain('src="');
    expect(html).toContain('data-testid="media-failure-notice"');
    expect(html).toContain(t.mediaGenerationFailed);
  });

  it("keeps a src-holding failure picture-less too (no stale frame)", () => {
    const html = render({ kind: "video", state: "failed" });
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
  });

  it("keeps audio failures picture-less as well", () => {
    const html = render({ kind: "audio", state: "failed" });
    expect(html).not.toContain("<audio");
    expect(html).toContain('data-testid="media-failure-notice"');
  });

  it("renders every non-media state inside the same letterbox frame", () => {
    // 未生成 / 排队 / 生成中 / 加载中 all share one frame box with the media
    // state, so switching between them cannot change the layout.
    const succeeded = frameClassesOf(render({ state: "succeeded" }));
    for (const state of ["idle", "queued", "generating", "succeeded"]) {
      const classes = frameClassesOf(render({ state, src: null }));
      expect(classes).toEqual(succeeded);
    }
  });

  it("labels the not-generated, queued and generating states per §7.8", () => {
    expect(render({ state: "idle", src: null })).toContain(t.notGenerated);
    expect(render({ state: "queued", src: null })).toContain(t.state_queued);
    expect(render({ state: "generating", src: null })).toContain(t.state_generating);
  });

  it("marks the generating state with the running status colour, not a raw palette class", () => {
    const html = render({ state: "generating", src: null });
    expect(html).toContain("status-running");
    expect(html).not.toMatch(/(?:bg|text|border)-(?:orange|amber|red|emerald|blue)-\d{2,3}/);
  });

  it("adds the stale badge on top of a normally rendered media frame", () => {
    const html = render({ state: "stale", frame: "card" });
    // Stale is an *additive* badge per §7.8 — the media still shows.
    expect(html).toContain("<img");
    expect(html).toContain(t.state_expired);
    expect(html).toContain('data-overlay="top-left"');
  });

  it("falls back to the neutral not-generated label for an unknown state", () => {
    expect(render({ state: "something_new", src: null })).toContain(t.notGenerated);
  });
});

describe("§7.6 overlay density (D-015)", () => {
  it("F0 (micro) carries no overlay at all", () => {
    const html = render({ frame: "micro" });
    expect(html).not.toContain("data-overlay=");
  });

  it("F1 (compact) shows only the top-right status and the bottom-left duration", () => {
    const html = render({ frame: "compact", kind: "video", duration: 8 });
    const positions = [...html.matchAll(/data-overlay="([a-z-]+)"/g)].map((m) => m[1]);
    expect(positions.sort()).toEqual(["bottom-left", "top-right"]);
    // F1 drops the zoom button and the media-type pill (§7.6).
    expect(html).not.toContain('data-overlay="bottom-right"');
    expect(html).not.toContain('data-overlay="top-left"');
    // §3.4/D-010: the duration pill is `m:ss`.
    expect(html).toContain("0:08");
  });

  it("renders no duration pill when the media has no known duration", () => {
    expect(render({ frame: "card", kind: "image" })).not.toContain('data-overlay="bottom-left"');
  });

  it("F2/F3 add the top-left type pill and the bottom-right zoom button", () => {
    for (const frame of ["card", "stage"] as const) {
      const html = render({ frame });
      const positions = [...html.matchAll(/data-overlay="([a-z-]+)"/g)].map((m) => m[1]);
      expect(positions).toContain("top-left");
      expect(positions).toContain("top-right");
    }
  });

  it("keeps every overlay on the theme-independent media scrim tokens (D-007)", () => {
    const html = render({ frame: "card", kind: "video" });
    // §2.5 fixed-colour media tokens, never a themeable palette class.
    expect(html).toContain("var(--mal-media-scrim)");
    expect(html).toContain("var(--mal-media-overlay-fg)");
    expect(html).toContain("var(--mal-media-control-bg)");
    expect(html).not.toMatch(/(?:bg|text|border)-(?:zinc|slate|gray|neutral)-\d{2,3}/);
    expect(html).not.toMatch(/(?:bg|text|border)-(?:black|white)\b/);
  });

  it("does not overlay a bare placeholder frame", () => {
    // §7.6 overlays decorate real media; an ungenerated slot shows only §7.8's
    // centred icon + label.
    const html = render({ frame: "card", state: "idle", src: null });
    expect(html).not.toContain("data-overlay=");
  });
});
