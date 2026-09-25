/**
 * QueueTaskCard — D-006 state five-state rendering + token migration
 * (T-E04-F08-017, docs/designs/2026-09-25-视觉规范.md §2.4 / §5.1 / §5.2).
 *
 * D-006 collapses every generation object's status presentation to five states
 * (queued neutral / running orange / awaiting teal / succeeded green / failed red),
 * with `cancelled` reading as neutral tertiary. The queue card is where a user
 * reads that status, so this file pins the token group each state lands in.
 *
 * Rendered through `renderToStaticMarkup` like GlobalQueueWidget.test.tsx: the
 * assertions are on the emitted class list, and the behavioural contract
 * (which actions appear for which state) stays in GlobalQueueWidget.test.tsx.
 */

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type QueueTask, QueueTaskCard } from "./QueueTaskCard";

function task(overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    id: "task-1",
    projectId: "project-1",
    type: "video_generation",
    relatedObject: { kind: "video_track", id: "track-1" },
    model: "model",
    description: "Generate video",
    state: "running",
    startTime: 1_000,
    endTime: null,
    failureReason: null,
    retryCount: 0,
    createdAt: 1_000,
    thumbnailPath: null,
    ...overrides,
  };
}

function chipClassFor(state: QueueTask["state"]): string {
  const html = renderToStaticMarkup(<QueueTaskCard task={task({ state })} />);
  const match = html.match(/class="chip inline-flex items-center gap-1 ([^"]+)"/);
  if (!match) throw new Error(`no state chip rendered for state=${state}`);
  return match[1]!;
}

describe("QueueTaskCard state five-state tokens (§2.4 D-006)", () => {
  // The queue row's `state` is the shared TaskState union
  // (packages/shared/src/enums.ts): pending | running | succeeded | failed | cancelled.
  it("renders pending (queued) as the neutral chip — no status color", () => {
    expect(chipClassFor("pending")).toBe("bg-chip text-fg-subtle");
  });

  it("renders running as the running (orange) chip", () => {
    expect(chipClassFor("running")).toBe("bg-status-running-soft text-status-running-fg");
  });

  it("renders succeeded as the success (green) chip", () => {
    expect(chipClassFor("succeeded")).toBe("bg-status-success-soft text-status-success-fg");
  });

  it("renders failed as the danger (red) chip", () => {
    expect(chipClassFor("failed")).toBe("bg-status-danger-soft text-status-danger-fg");
  });

  it("renders cancelled as neutral tertiary (§2.4: distinguished by copy, not color)", () => {
    expect(chipClassFor("cancelled")).toBe("bg-chip text-fg-subtle");
  });

  it("never gives two different states the same color group", () => {
    const groups = new Map([
      ["pending", "neutral"],
      ["running", "running"],
      ["succeeded", "success"],
      ["failed", "danger"],
      ["cancelled", "neutral"],
    ]);
    const classes = new Map<string, string[]>();
    for (const state of groups.keys() as Iterable<QueueTask["state"]>) {
      const cls = chipClassFor(state);
      classes.set(cls, [...(classes.get(cls) ?? []), state]);
    }
    // pending and cancelled intentionally share the neutral treatment (D-006);
    // the other three must each own a distinct color group.
    expect(classes.get("bg-chip text-fg-subtle")?.sort()).toEqual(["cancelled", "pending"]);
    expect(classes.get("bg-status-running-soft text-status-running-fg")).toEqual(["running"]);
    expect(classes.get("bg-status-success-soft text-status-success-fg")).toEqual(["succeeded"]);
    expect(classes.get("bg-status-danger-soft text-status-danger-fg")).toEqual(["failed"]);
  });
});

describe("QueueTaskCard card chrome token migration (§5.1 / §5.2)", () => {
  it("uses the container radius and the border-line slot on the card frame", () => {
    const html = renderToStaticMarkup(<QueueTaskCard task={task()} />);
    expect(html).toContain("rounded-xl border border-line");
    expect(html).not.toContain("border-edge");
  });

  it("renders compact actions through the btn-ghost/btn-xs primitive, not ad-hoc padding", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard task={task()} onCancel={() => undefined} onNavigate={() => undefined} />,
    );
    expect(html).toContain("btn-ghost btn-xs");
    expect(html).not.toContain("px-2 py-1 text-xs");
  });

  it("colors the delete action with the danger status token, not a raw palette class", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard
        task={task({ state: "failed", failureReason: "provider failed" })}
        onDelete={() => undefined}
      />,
    );
    expect(html).toContain("text-status-danger-fg");
    expect(html).not.toMatch(/text-red-\d/);
  });
});
