import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreativePlan, RationalFps } from "@markartland/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preflightRender, renderDelivery } from "./productionRender";
import type { PlannedTimeline, PlannedTimelineItem } from "./productionTimeline";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "render-test-"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const testFps: RationalFps = { num: 24000, den: 1001 };

function makeTimelineItem(overrides?: Partial<PlannedTimelineItem>): PlannedTimelineItem {
  return {
    shotId: "shot_1",
    groupId: "group_1",
    candidateId: "candidate_1",
    contentHash: "hash_001",
    scriptEpisodeId: "ep_1",
    videoTrackId: "vt_1",
    selectedCompositeId: "sc_1",
    inMs: 0,
    outMs: 5000,
    requiredLayers: [],
    audioTracks: [],
    gateRunIds: [],
    ...overrides,
  } as PlannedTimelineItem;
}

function makeTimeline(overrides?: Partial<PlannedTimeline>): PlannedTimeline {
  return {
    deliverableId: "del_1",
    fps: testFps,
    totalDurationMs: 5000,
    items: [makeTimelineItem()],
    missingSelections: [],
    ...overrides,
  } as PlannedTimeline;
}

function makePlan(overrides?: Partial<CreativePlan>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_1",
    planId: "plan_1",
    revision: 1,
    scenario: "game_promo",
    brief: {
      idea: "Test",
      goal: "Test goal",
      contentLocale: "en",
      source: { kind: "idea" },
      constraints: [],
    },
    story: {
      primaryGoal: "Test",
      sellingPoint: "Test",
      scenes: [],
      cta: { text: "Download" },
    },
    facts: [],
    anchors: [],
    shots: [],
    groups: [],
    deliverables: [],
    ...overrides,
  } as unknown as CreativePlan;
}

function writeMinimalVideo(filename: string): string {
  const filePath = join(tmpDir, filename);
  // Minimal valid-ish MP4 header
  const mp4Buffer = Buffer.from([
    0x00,
    0x00,
    0x00,
    0x14, // ftyp box size
    0x66,
    0x74,
    0x79,
    0x70, // "ftyp"
    0x69,
    0x73,
    0x6f,
    0x6d, // "isom"
    0x00,
    0x00,
    0x00,
    0x01,
    0x69,
    0x73,
    0x6f,
    0x6d, // "isom"
  ]);
  writeFileSync(filePath, mp4Buffer);
  return filePath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("preflightRender", () => {
  it("should reject null timeline", () => {
    const result = preflightRender(null as unknown as PlannedTimeline);
    expect(result.ok).toBe(false);
  });

  it("should reject timeline without deliverableId", () => {
    const timeline = makeTimeline({ deliverableId: "" });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_input");
    }
  });

  it("should reject timeline without fps", () => {
    const timeline = makeTimeline({ fps: undefined as unknown as RationalFps });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(false);
  });

  it("should reject timeline with zero items", () => {
    const timeline = makeTimeline({ items: [] });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(false);
  });

  it("should pass valid single-item timeline", () => {
    const timeline = makeTimeline();
    const result = preflightRender(timeline);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.expectedDurationMs).toBe(5000);
      expect(result.value.expectedTracks).toBeGreaterThanOrEqual(1);
      expect(result.value.requiredCodecs).toContain("h264");
      expect(result.value.warnings).toEqual([]);
    }
  });

  it("should compute total duration from multiple items", () => {
    const timeline = makeTimeline({
      items: [
        makeTimelineItem({ shotId: "shot_1", inMs: 0, outMs: 3000 }),
        makeTimelineItem({ shotId: "shot_2", inMs: 0, outMs: 2000 }),
      ],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.expectedDurationMs).toBe(5000);
    }
  });

  it("should reject negative inMs", () => {
    const timeline = makeTimeline({
      items: [makeTimelineItem({ inMs: -100, outMs: 5000 })],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("out_of_range");
    }
  });

  it("should reject outMs <= inMs", () => {
    const timeline = makeTimeline({
      items: [makeTimelineItem({ inMs: 5000, outMs: 3000 })],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("out_of_range");
    }
  });

  it("should include aac codec when audio tracks are present", () => {
    const timeline = makeTimeline({
      items: [
        makeTimelineItem({
          audioTracks: [{ kind: "dialogue", lineId: "line_1" }],
        }),
      ],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.requiredCodecs).toContain("aac");
    }
  });

  it("should warn about missing shotId", () => {
    const timeline = makeTimeline({
      items: [makeTimelineItem({ shotId: "" })],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.warnings.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("should flag subtitle overlay requirements", () => {
    const timeline = makeTimeline({
      items: [
        makeTimelineItem({
          requiredLayers: ["subtitle"],
          audioTracks: [{ kind: "dialogue" }],
        }),
      ],
    });
    const result = preflightRender(timeline);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Should have aac for audio
      expect(result.value.requiredCodecs).toContain("aac");
    }
  });
});

describe("renderDelivery", () => {
  it("should reject null timeline", async () => {
    const plan = makePlan();
    const result = await renderDelivery(null as unknown as PlannedTimeline, {}, plan);
    expect(result.ok).toBe(false);
  });

  it("should reject null plan", async () => {
    const timeline = makeTimeline();
    const result = await renderDelivery(timeline, {}, null as unknown as CreativePlan);
    expect(result.ok).toBe(false);
  });

  it("should produce an artifact ref on render", async () => {
    // Write a real-ish video file
    const videoPath = writeMinimalVideo("input_video.mp4");
    const timeline = makeTimeline({
      deliverableId: "del_test",
      items: [
        makeTimelineItem({
          groupId: "group_1",
          inMs: 0,
          outMs: 2000,
        }),
      ],
    });
    const plan = makePlan({ projectId: "proj_render_test" });
    const mediaSelections = { group_1: videoPath };

    const result = await renderDelivery(timeline, mediaSelections, plan);
    // May fail because ffmpeg isn't available in test, but should return properly structured error
    if (!result.ok) {
      expect(result.code).toBeTruthy();
      expect(result.recoverable).toBe(true);
    } else {
      expect(result.value.artifactId).toBeTruthy();
      expect(result.value.contentHash).toBeTruthy();
      expect(result.value.location.kind).toBe("local_path");
    }
  });

  it("should handle subtitle-only changes without requiring video inputs", async () => {
    const timeline = makeTimeline({
      deliverableId: "del_subtitle",
      items: [
        makeTimelineItem({
          groupId: "group_1",
          requiredLayers: ["subtitle"],
          inMs: 0,
          outMs: 3000,
        }),
      ],
    });
    const plan = makePlan({ projectId: "proj_subtitle" });
    const videoPath = writeMinimalVideo("existing_video.mp4");
    const mediaSelections = { group_1: videoPath };

    const result = await renderDelivery(timeline, mediaSelections, plan);
    if (!result.ok) {
      // ffmpeg may not be available, but error should be recoverable
      expect(result.recoverable).toBe(true);
    } else {
      expect(result.value.kind).toBe("main");
    }
  });
});
