import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BreakdownReport } from "./BreakdownReport";

describe("BreakdownReport", () => {
  afterEach(cleanup);
  it("shows running progress and unrecognized dialogue for each empty shot", () => {
    render(
      <BreakdownReport
        breakdown={{
          title: "Reference",
          state: "running",
          phase: "scanning",
          dialogue: { state: "unrecognized" },
          progress: { done: 3, total: 12 },
          sourceUrl: "/video",
        }}
        shots={[
          { id: "a", startMs: 0, endMs: 1000, dialogue: [] },
          { id: "b", startMs: 1000, endMs: 2000, dialogue: [] },
        ]}
      />,
    );
    expect(screen.getByText(/Breaking down/)).toBeTruthy();
    expect(screen.getByText(/3\/12/)).toBeTruthy();
    expect(screen.getAllByText("Not recognized")).toHaveLength(2);
  });

  it("handles real route data fields and rhythm cards", () => {
    render(
      <BreakdownReport
        breakdown={{
          id: "bd-1",
          projectId: "p-1",
          title: "Trailer Breakdown",
          state: "succeeded",
          phase: "done",
          dialogue: { state: "unrecognized" },
          progress: { segmentsDone: 10, segmentsTotal: 10, shotsDone: 2, shotsTotal: 2 },
          rhythm: {
            shotCount: 2,
            meanShotMs: 1500,
            medianShotMs: 1500,
            cutsPerMinute: 40,
            summary: "Fast paced action sequence",
          },
          sourceFacts: { durationMs: 3000 },
          sourceUrl: "/video.mp4",
        }}
        shots={[
          {
            id: "s1",
            ord: 0,
            startMs: 0,
            endMs: 1500,
            dialogueLines: [{ startMs: 200, endMs: 800, text: "Look out!" }],
            vision: { shotSize: "close_up", cameraMovement: "pan_right", action: "Running" },
          },
          {
            id: "s2",
            ord: 1,
            startMs: 1500,
            endMs: 3000,
            dialogueLines: [],
          },
        ]}
      />,
    );

    expect(screen.getByText("Trailer Breakdown")).toBeTruthy();
    expect(screen.getByText("Fast paced action sequence")).toBeTruthy();
    expect(screen.getByText("Look out!")).toBeTruthy();
    expect(screen.getByText("close_up")).toBeTruthy();
    expect(screen.getByText("pan_right")).toBeTruthy();
    expect(screen.getAllByText("Not recognized")).toHaveLength(1);
  });
});
