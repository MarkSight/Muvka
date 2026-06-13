import { join } from "node:path";
import { createDb, runMigrations } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { TaskCenter } from "../center.js";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "db", "drizzle"));
  return db;
}

describe("TaskCenter", () => {
  it("creates, runs, and completes tasks", async () => {
    const center = new TaskCenter(makeDb());
    const seen: string[] = [];
    center.registerWorker("video_generation", async (task) => {
      seen.push(task.id);
    });

    const task = center.create({
      projectId: "p1",
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "trk_1" },
      model: "wan-2-6-i2v",
      description: "Generate shot 12",
    });
    expect(task.state).toBe("pending");

    await center.tick();
    const done = center.get(task.id);
    expect(seen).toEqual([task.id]);
    expect(done?.state).toBe("succeeded");
    expect(done?.startTime).not.toBeNull();
    expect(done?.endTime).not.toBeNull();
  });

  it("retries up to maxRetries then fails with the reason", async () => {
    const center = new TaskCenter(makeDb());
    let attempts = 0;
    center.registerWorker("asset_image_generation", async () => {
      attempts++;
      throw new Error("provider exploded");
    });

    const task = center.create({
      projectId: "p1",
      type: "asset_image_generation",
      maxRetries: 1,
    });

    await center.tick(); // attempt 1 → back to pending
    expect(center.get(task.id)?.state).toBe("pending");
    await center.tick(); // attempt 2 → failed
    const failed = center.get(task.id);
    expect(attempts).toBe(2);
    expect(failed?.state).toBe("failed");
    expect(failed?.failureReason).toBe("provider exploded");

    // manual retry re-queues
    const retried = center.retry(task.id);
    expect(retried?.state).toBe("pending");
  });

  it("does not let unregistered-type tasks starve runnable ones", async () => {
    const center = new TaskCenter(makeDb(), { concurrency: 2 });
    const seen: string[] = [];
    center.registerWorker("export", async (task) => {
      seen.push(task.id);
    });

    // Three workerless tasks queued ahead of the runnable one — they used to
    // fill the concurrency slice and block it forever.
    center.create({ projectId: "p1", type: "video_generation" });
    center.create({ projectId: "p1", type: "video_generation" });
    center.create({ projectId: "p1", type: "video_generation" });
    const runnable = center.create({ projectId: "p1", type: "export" });

    await center.tick();
    expect(seen).toEqual([runnable.id]);
    expect(center.get(runnable.id)?.state).toBe("succeeded");
  });

  it("lists by project and state, and cancels", async () => {
    const center = new TaskCenter(makeDb());
    const a = center.create({ projectId: "p1", type: "export" });
    center.create({ projectId: "p2", type: "export" });

    expect(center.list("p1")).toHaveLength(1);
    center.cancel(a.id);
    expect(center.get(a.id)?.state).toBe("cancelled");
    expect(center.list("p1", ["cancelled"])).toHaveLength(1);
  });
});
