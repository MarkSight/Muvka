import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationTimeline, type CreationTimelineProps } from "./CreationTimeline";
import type { TimelineOutputRow, TimelineRequestWithOutputs } from "./creationTimelineModel";

/* D-006/D-011/D-025：请求卡、partial 分组、候选卡占位、晚到标记、动作能力门控、无自动播放。 */

function output(id: string, overrides: Partial<TimelineOutputRow> = {}): TimelineOutputRow {
  return {
    id,
    requestId: "req_1",
    ordinal: 0,
    state: "ready",
    mediaVersionId: "mv_1",
    ...overrides,
  };
}

function request(overrides: Partial<TimelineRequestWithOutputs> = {}): TimelineRequestWithOutputs {
  return {
    id: "req_1",
    state: "succeeded",
    createdAt: Date.UTC(2026, 0, 1),
    modality: "video",
    promptText: "a lighthouse in the storm",
    outputs: [output("out_1")],
    ...overrides,
  };
}

function timelineProps(overrides: Partial<CreationTimelineProps> = {}): CreationTimelineProps {
  return {
    requests: [],
    ...overrides,
  };
}

describe("CreationTimeline requests (D-006/D-025)", () => {
  it("renders the frozen prompt, state label, modality and created date", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).toContain('data-creation-timeline="true"');
    expect(html).toContain("a lighthouse in the storm");
    expect(html).toContain('data-request-state-label="succeeded"');
    expect(html).toContain("Succeeded");
    expect(html).toContain("video");
    expect(html).toContain("2026-01-01");
  });

  it("renders the empty state when no requests exist", () => {
    const html = renderToStaticMarkup(<CreationTimeline {...timelineProps()} />);
    expect(html).toContain('data-timeline-empty="true"');
    expect(html).toContain("No requests yet");
  });

  it("keeps an aria-live polite region for state changes (D-010)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-timeline-live="true"');
  });

  it("renders the lineage line when the request derived from another one", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request({ parentRequestId: "req_0", operation: "extend" })],
        })}
      />,
    );
    expect(html).toContain('data-lineage="true"');
    expect(html).toContain("Derived from request req_0");
    expect(html).toContain("extend");
  });

  it("hides the lineage line for root requests", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).not.toContain("data-lineage");
  });

  it("offers load-more only when a cursor page remains", () => {
    const withMore = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()], hasMore: true })} />,
    );
    expect(withMore).toContain("Load earlier requests");
    const withoutMore = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(withoutMore).not.toContain("Load earlier requests");
  });
});

describe("CreationTimeline partial failure (D-006 局部失败)", () => {
  it("splits partial results into succeeded and failed groups with a badge", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              state: "partially_succeeded",
              outputs: [
                output("out_ok", { state: "ready" }),
                output("out_bad", {
                  state: "failed",
                  errorReason: "quota exceeded",
                  mediaVersionId: null,
                }),
              ],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-badge="partial"');
    expect(html).toContain("Partial failure");
    expect(html).toContain('data-output-group="succeeded"');
    expect(html).toContain('data-output-group="failed"');
    expect(html).toContain("Succeeded");
    expect(html).toContain("Failed");
    expect(html).toContain("quota exceeded");
  });

  it("renders a single ungrouped candidate list for clean requests", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()] })} />,
    );
    expect(html).not.toContain('data-output-group="succeeded"');
    expect(html).toContain('data-candidate-id="out_1"');
  });
});

describe("CreationCandidateCard (D-011/D-025/D-013)", () => {
  it("shows a placeholder frame with the media-pending note for ready candidates without a stored version", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "ready", ordinal: 2, mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-frame="true"');
    expect(html).toContain('data-candidate-state="ready"');
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-media-pending-note="true"');
    expect(html).toContain("Media serving is wired by the project asset viewer owner.");
  });

  it("shows the error reason for failed candidates instead of a media frame note", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [
                output("out_1", {
                  state: "quarantined",
                  errorReason: "policy: real-person",
                  mediaVersionId: null,
                }),
              ],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-error="true"');
    expect(html).toContain("policy: real-person");
    expect(html).not.toContain('data-media-pending-note="true"');
  });

  it("badges late results and native audio", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { lateResult: true, hasNativeAudio: true })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-badge="late-result"');
    expect(html).toContain("Late result");
    expect(html).toContain('data-badge="native-audio"');
    expect(html).toContain("Native audio");
  });

  it("renders video candidates through the shared MediaPreview, paused and metadata-only (F-016)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request({ outputs: [output("out_1"), output("out_2", { ordinal: 1 })] })],
        })}
      />,
    );
    // Ready + mediaVersionId → the shared preview mounts a <video> with the
    // safe defaults and its own play control (no native controls, no autoplay).
    expect(html).toContain("<video");
    expect(html).toContain('src="/api/media-versions/mv_1"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain("playsInline");
    expect(html).toContain("muted");
    expect(html).not.toContain("autoplay");
    expect(html).not.toContain("controls");
    // MediaPreview's accessible play affordance is the only starting point.
    expect(html).toContain('aria-label="Play"');
    // The MediaPreview frame carries the candidate-media geometry class.
    expect(html).toContain("creation-candidate-media");
    // No placeholder note when media is rendered.
    expect(html).not.toContain('data-media-pending-note="true"');
  });

  it("renders an img element for ready image candidates (D-011)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "image",
              outputs: [output("out_img", { mediaKind: "image", width: 1024, height: 768 })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<img");
    expect(html).toContain("loading=");
    expect(html).toContain("/api/media-versions/mv_1");
    // 2026-09-24: the frame crops into one of two fixed boxes (4:3 landscape /
    // 3:4 portrait) from the version's orientation, not its exact pixel ratio
    // — 1024x768 is landscape, so it buckets to 4:3 (which happens to equal
    // its own ratio here; `frameOrientationRatio` is covered directly in
    // mediaVersionFormat.test.ts for the non-4:3/3:4 cases).
    expect(html).toContain(`aspect-ratio:${4 / 3}`);
  });

  it("falls back to the portrait box when a candidate has no dimensions (F-016)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "image",
              outputs: [output("out_img", { mediaKind: "image", width: null, height: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<img");
    // frameOrientationRatio defaults to 3:4 portrait until the client-observed
    // natural size (onNaturalSize) reports the real orientation.
    expect(html).toContain(`aspect-ratio:${3 / 4}`);
  });

  it("renders an audio element for ready audio candidates (D-011)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              modality: "audio",
              outputs: [output("out_aud", { mediaKind: "audio", durationMs: 5000 })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain("<audio");
    expect(html).toContain("controls");
  });

  it("shows a placeholder frame for ready candidates without a media version", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "ready", mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-candidate-frame="true"');
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("data-generation-wave-loader");
  });

  it("shows a placeholder frame with the generation wave loader for materializing candidates", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [output("out_1", { state: "materializing", mediaVersionId: null })],
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-candidate-has-media="false"');
    expect(html).toContain('data-generation-wave-loader="true"');
    expect(html).toContain('preserveAspectRatio="none"');
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<img");
  });

  it("keeps every declared action visible and marks the unwired ones disabled with an explanation (F-017)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request()],
          onUseAsReference: vi.fn(),
          onArchive: vi.fn(),
        })}
      />,
    );
    // Wired + capability-allowed actions stay enabled.
    expect(html).toContain(
      'data-candidate-action="use_reference" data-candidate-action-wired="true"',
    );
    expect(html).toContain('data-candidate-action="archive" data-candidate-action-wired="true"');
    // Unwired actions are no longer silently missing: they render disabled and
    // explain that this surface does not offer them.
    expect(html).toContain('data-candidate-action="download" data-candidate-action-wired="false"');
    expect(html).toContain("This action is not available on this surface.");
  });

  it("never renders variant/extend/regenerate — only download/use_reference/archive stay buttons (2026-09-24)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request()],
          onDownload: vi.fn(),
          onUseAsReference: vi.fn(),
          onArchive: vi.fn(),
          onVariant: vi.fn(),
          onExtend: vi.fn(),
          onRegenerate: vi.fn(),
        })}
      />,
    );
    expect(html).toContain('data-candidate-action="download"');
    expect(html).toContain('data-candidate-action="use_reference"');
    expect(html).toContain('data-candidate-action="archive"');
    expect(html).not.toContain('data-candidate-action="variant"');
    expect(html).not.toContain('data-candidate-action="extend"');
    expect(html).not.toContain('data-candidate-action="regenerate"');
  });

  it("enables the download action once the parent wires it (F-017)", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline {...timelineProps({ requests: [request()], onDownload: vi.fn() })} />,
    );
    expect(html).toContain('data-candidate-action="download" data-candidate-action-wired="true"');
    expect(html).not.toContain(
      'data-candidate-action="download" data-candidate-action-wired="false"',
    );
  });

  it("disables actions on failed candidates and states the reason", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [
            request({
              outputs: [
                output("out_1", { state: "failed", errorReason: "boom", mediaVersionId: null }),
              ],
            }),
          ],
          onDownload: vi.fn(),
          onUseAsReference: vi.fn(),
        })}
      />,
    );
    expect(html).toMatch(/data-candidate-action="download"[^>]* disabled/);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Failed candidates have no actions.");
  });

  it("keeps capability-gated actions enabled for ready candidates", () => {
    const html = renderToStaticMarkup(
      <CreationTimeline
        {...timelineProps({
          requests: [request()],
          onDownload: vi.fn(),
          onArchive: vi.fn(),
        })}
      />,
    );
    expect(html).toContain('data-candidate-action="download"');
    expect(html).not.toMatch(/data-candidate-action="download"[^>]* disabled/);
  });
});
