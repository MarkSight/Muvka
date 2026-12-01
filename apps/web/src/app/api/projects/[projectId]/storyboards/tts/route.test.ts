import { addTrack, makeAssemblyDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { applyStoryboardEdit } from "@/lib/server/storyboardWrite";
import { type MuvkaDb, storyboards, tasks } from "@muvka/db";
import { VideoDescSchema } from "@muvka/shared";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  db: null as MuvkaDb | null,
  createOrReuseActive: vi.fn(),
  defaultModelRefForKind: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "u" }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: mocks.defaultModelRefForKind,
}));

it("resumes the failed dubbing task once from production, including an outdated recording", async () => {
  const db = makeAssemblyDb();
  mocks.db = db;
  try {
    const center = new TaskCenter(db);
    mocks.createOrReuseActive.mockImplementation(center.createOrReuseActive.bind(center));
    mocks.defaultModelRefForKind.mockReturnValue("voice");
    const { storyboardId: id } = addTrack(db, 1, { dialogueLines: 1, audioPath: "old.wav" });
    expect(
      applyStoryboardEdit(db, "p", id, {
        dialogue: [{ line: "新台词", characterAssetId: null, speaker: "旁白", kind: "narration" }],
      }),
    ).toMatchObject({ ok: true });
    const task = center.create({
      projectId: "p",
      type: "tts_generation",
      model: "voice",
      relatedObject: { kind: "storyboard", id },
    });
    db.update(tasks).set({ state: "failed", endTime: 1 }).where(eq(tasks.id, task.id)).run();
    db.update(storyboards).set({ audioState: "failed" }).where(eq(storyboards.id, id)).run();
    const request = () =>
      new Request("http://localhost", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storyboardIds: [id], onlyMissing: true }),
      });
    const ctx = { params: Promise.resolve({ projectId: "p" }) };
    expect(await (await POST(request(), ctx)).json()).toMatchObject({
      reusedTaskIds: [task.id],
      createdTaskIds: [],
    });
    expect(await (await POST(request(), ctx)).json()).toMatchObject({ taskIds: [] });
    expect(center.list("p")).toHaveLength(1);
    expect(center.get(task.id)).toMatchObject({ state: "pending", retryCount: 1, endTime: null });
  } finally {
    mocks.createOrReuseActive.mockReset();
    db.$client.close();
    mocks.db = null;
  }
});

it("queues only missing dialogue on the server, even when the browser submits stale ids", async () => {
  const db = makeAssemblyDb();
  mocks.db = db;
  try {
    mocks.createOrReuseActive.mockReturnValue({ task: { id: "task_1" }, reused: false });
    mocks.defaultModelRefForKind.mockReturnValue("comfyui-drama3-tts");
    const missing = addTrack(db, 1).storyboardId;
    const existing = addTrack(db, 2, { audioPath: "already.wav" }).storyboardId;
    const running = addTrack(db, 3).storyboardId;
    const silent = addTrack(db, 4).storyboardId;
    for (const [id, line] of [
      [missing, "你好"],
      [existing, "你好"],
      [running, "你好"],
      [silent, " "],
    ] as const) {
      db.update(storyboards)
        .set({
          videoDesc: VideoDescSchema.parse({
            dialogue: [{ speaker: "旁白", line, kind: "narration" }],
          }),
        })
        .where(eq(storyboards.id, id))
        .run();
    }
    db.update(storyboards)
      .set({ audioState: "generating" })
      .where(eq(storyboards.id, running))
      .run();
    const request = () =>
      new Request("http://localhost", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storyboardIds: [missing, existing, running, silent],
          onlyMissing: true,
        }),
      });
    const ctx = { params: Promise.resolve({ projectId: "p" }) };
    const response = await POST(request(), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ taskIds: ["task_1"] });
    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tts_generation",
        model: "comfyui-drama3-tts",
        relatedObject: { kind: "storyboard", id: missing },
      }),
      false,
    );
    expect(await (await POST(request(), ctx)).json()).toMatchObject({ taskIds: [] });
    expect(mocks.createOrReuseActive).toHaveBeenCalledOnce();
    expect(db.select().from(storyboards).where(eq(storyboards.id, existing)).get()?.audioPath).toBe(
      "already.wav",
    );
  } finally {
    db.$client.close();
    mocks.db = null;
  }
});
