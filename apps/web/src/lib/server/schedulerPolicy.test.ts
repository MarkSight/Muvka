import { join } from "node:path";
import {
  chapters,
  createDb,
  modelBindings,
  novels,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it, vi } from "vitest";
import { probeLocalDependencies } from "./connectionStatus";
import {
  buildPoolPolicy,
  getLocalEndpointLease,
  localEndpointLease,
  shouldReleaseSchedulingSlotAfterProviderSubmission,
} from "./schedulerPolicy";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function task(type: string): TaskRow {
  return {
    id: `tsk_${type}`,
    projectId: "prj_1",
    type,
    relatedObject: null,
    model: null,
    description: type,
    state: "pending",
    startTime: null,
    endTime: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 2,
    payload: {},
    createdAt: 1,
  } as TaskRow;
}

describe("buildPoolPolicy", () => {
  it("never gates dispatch on a health probe (禁止内部空转, 2026-06-23)", () => {
    // Regression: a flaky /system_stats ping could mark a live provider
    // "disconnected" and HOLD its pool, so submitted jobs sat in queue
    // "spinning" though the backend was fine. Dispatch must always be eligible;
    // a real connection failure surfaces from the send, not a preemptive gate.
    const db = makeDb();
    const policy = buildPoolPolicy(db);
    expect(policy.healthy?.("comfyui")).toBe(true);
    expect(policy.healthy?.("any-provider-id")).toBe(true);
  });

  it("routes novel text generation tasks through the configured text provider pool", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "cfg_1",
        providerId: "deepseek",
        enabled: true,
        concurrency: null,
        rateLimitPerMin: null,
        inputValues: {},
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();

    const policy = buildPoolPolicy(db);

    expect(policy.poolKey?.(task("story_bible_generation"))).toBe("deepseek::cfg_1");
    expect(policy.poolKey?.(task("chapter_outline_generation"))).toBe("deepseek::cfg_1");
    expect(policy.poolKey?.(task("chapter_writing"))).toBe("deepseek::cfg_1");
  });

  it("routes the retired video_prompt_generation task type through the text pool, not the video pool", () => {
    // Regression: the legacy `video_prompt_generation` task type is never
    // created by current code (video-track prompts now run as
    // `prompt_generation`, gated separately below), but a task persisted by an
    // older build must still drain through the correct pool on restart — the
    // narrative pass it runs hits the project's TEXT model, never the video
    // provider, so it must never be gated on (or exempt via) the video pool.
    const db = makeDb();
    db.insert(providerConfigs)
      .values([
        {
          id: "cfg_video",
          providerId: "comfyui",
          enabled: true,
          concurrency: null,
          rateLimitPerMin: null,
          inputValues: {},
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "cfg_text",
          providerId: "deepseek",
          enabled: true,
          concurrency: null,
          rateLimitPerMin: null,
          inputValues: {},
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();

    const policy = buildPoolPolicy(db);

    expect(policy.poolKey?.(task("video_prompt_generation"))).toBe("deepseek::cfg_text");
    expect(policy.poolKey?.(task("video_generation"))).toBe("comfyui::cfg_video");
  });

  it("gates a video-track prompt_generation task on the TEXT pool, not the track's video model", () => {
    // Regression: a video_track prompt_generation task's narrative-synthesis
    // pass calls the LLM via the project's default text model (see
    // synthesizeTrackNarrative in workers.ts) even though `task.model` on the
    // task row holds the track's VIDEO model (used only for prompt
    // formatting). Before this fix, poolKey() exempted this task from pooling
    // entirely, letting it hit the single-GPU text model fully unthrottled.
    const db = makeDb();
    db.insert(providerConfigs)
      .values([
        {
          id: "cfg_video",
          providerId: "comfyui",
          enabled: true,
          concurrency: null,
          rateLimitPerMin: null,
          inputValues: {},
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "cfg_text",
          providerId: "deepseek",
          enabled: true,
          concurrency: null,
          rateLimitPerMin: null,
          inputValues: {},
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();

    const policy = buildPoolPolicy(db);
    const row = {
      ...task("prompt_generation"),
      relatedObject: { kind: "video_track", id: "trk_1" },
      model: "comfyui::wan-i2v",
    } as TaskRow;

    expect(policy.poolKey?.(row)).toBe("deepseek::cfg_text");
  });

  it("leaves a video-track prompt_generation task ungated when no text provider is configured", () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "cfg_video",
        providerId: "comfyui",
        enabled: true,
        concurrency: null,
        rateLimitPerMin: null,
        inputValues: {},
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();

    const policy = buildPoolPolicy(db);
    const row = {
      ...task("prompt_generation"),
      relatedObject: { kind: "video_track", id: "trk_1" },
      model: "comfyui::wan-i2v",
    } as TaskRow;

    expect(policy.poolKey?.(row)).toBeNull();
  });

  it("gives two users' personal connections for the same provider distinct pools with independent concurrency (D8)", () => {
    const db = makeDb();
    db.insert(users)
      .values([
        { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
        { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
      ])
      .run();
    db.insert(projects)
      .values([
        { id: "prj_a", userId: "usr_a", name: "A", createdAt: 1, updatedAt: 1 },
        { id: "prj_b", userId: "usr_b", name: "B", createdAt: 1, updatedAt: 1 },
      ])
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "cfg_a",
          providerId: "deepseek",
          userId: "usr_a",
          enabled: true,
          concurrency: 3,
          rateLimitPerMin: null,
          inputValues: { apiKey: "a-key" },
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "cfg_b",
          providerId: "deepseek",
          userId: "usr_b",
          enabled: true,
          concurrency: 9,
          rateLimitPerMin: null,
          inputValues: { apiKey: "b-key" },
          enabledModels: [],
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();

    const policy = buildPoolPolicy(db);
    const taskA = { ...task("story_bible_generation"), projectId: "prj_a" } as TaskRow;
    const taskB = { ...task("story_bible_generation"), projectId: "prj_b" } as TaskRow;

    const poolA = policy.poolKey?.(taskA);
    const poolB = policy.poolKey?.(taskB);
    expect(poolA).toBe("deepseek::cfg_a");
    expect(poolB).toBe("deepseek::cfg_b");
    expect(poolA).not.toBe(poolB);
    // Each pool's concurrency comes from its own owner's config row, not a
    // shared/blended value — a's personal limit never throttles b's or vice versa.
    expect(policy.concurrency?.(poolA!)).toBe(3);
    expect(policy.concurrency?.(poolB!)).toBe(9);
  });

  it("serializes chapter writing by source novel", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(novels)
      .values({
        id: "nvl_1",
        projectId: "prj_1",
        title: "Novel",
        author: "",
        sourcePath: null,
        mode: "authored",
        idea: "",
        styleId: "",
        setup: {},
        status: "outlined",
        createdAt: 1,
      })
      .run();
    db.insert(chapters)
      .values({
        id: "chp_1",
        novelId: "nvl_1",
        projectId: "prj_1",
        index: 0,
        title: "Chapter 1",
        content: "",
        outline: "",
        writeState: "idle",
      })
      .run();

    const policy = buildPoolPolicy(db);
    const row = {
      ...task("chapter_writing"),
      relatedObject: { kind: "chapter", id: "chp_1" },
    } as TaskRow;

    expect(policy.serialKey?.(row)).toBe("chapter_writing:nvl_1");
  });

  it("serializes mutations that target the same image, video, or audio output", () => {
    const db = makeDb();
    const policy = buildPoolPolicy(db);

    const mediaTask = (type: string, kind: string, id: string) =>
      ({ ...task(type), relatedObject: { kind, id } }) as TaskRow;

    expect(policy.serialKey?.(mediaTask("asset_image_generation", "asset", "ast_1"))).toBe(
      "media:image:prj_1:asset:ast_1",
    );
    expect(policy.serialKey?.(mediaTask("storyboard_image_generation", "storyboard", "sb_1"))).toBe(
      "media:image:prj_1:storyboard:sb_1",
    );
    expect(policy.serialKey?.(mediaTask("tts_generation", "storyboard", "sb_1"))).toBe(
      "media:audio:prj_1:storyboard:sb_1",
    );
    expect(policy.serialKey?.(mediaTask("video_prompt_generation", "video_track", "trk_1"))).toBe(
      "media:video:prj_1:video_track:trk_1",
    );
    expect(policy.serialKey?.(mediaTask("video_generation", "video_track", "trk_1"))).toBe(
      "media:video:prj_1:video_track:trk_1",
    );
  });
});

describe("provider submission scheduling slots", () => {
  it("keeps local ComfyUI capacity occupied until the GPU job finishes", () => {
    expect(shouldReleaseSchedulingSlotAfterProviderSubmission("comfyui")).toBe(false);
    expect(shouldReleaseSchedulingSlotAfterProviderSubmission("generic-video")).toBe(true);
  });
});

describe("local endpoint lease", () => {
  it("uses one global lease instance and queues a different local endpoint kind", async () => {
    expect(getLocalEndpointLease()).toBe(localEndpointLease);

    let releaseComfy!: () => void;
    let comfyEntered!: () => void;
    const comfyReady = new Promise<void>((resolve) => {
      comfyEntered = resolve;
    });
    const comfyRelease = new Promise<void>((resolve) => {
      releaseComfy = resolve;
    });
    const comfy = localEndpointLease.run(
      "comfyui",
      async () => {
        comfyEntered();
        await comfyRelease;
        return "comfy";
      },
      { switchWaitMs: 5, timeoutMs: 100 },
    );
    await comfyReady;

    let lmstudioStarted = false;
    const lmstudio = localEndpointLease.run(
      "lmstudio",
      async () => {
        lmstudioStarted = true;
        return "lmstudio";
      },
      { switchWaitMs: 5, timeoutMs: 100 },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lmstudioStarted).toBe(false);

    releaseComfy();
    await expect(comfy).resolves.toBe("comfy");
    await expect(lmstudio).resolves.toBe("lmstudio");
    expect(lmstudioStarted).toBe(true);
  });

  it("releases the lease after an exception so the next kind can proceed", async () => {
    await expect(
      localEndpointLease.run(
        "comfyui",
        async () => {
          throw new Error("boom");
        },
        { switchWaitMs: 0, timeoutMs: 100 },
      ),
    ).rejects.toThrow("boom");

    await expect(
      localEndpointLease.run("lmstudio", async () => "recovered", {
        switchWaitMs: 0,
        timeoutMs: 100,
      }),
    ).resolves.toBe("recovered");
  });

  it("returns deterministic one-shot errors for all three local dependency probes", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    const runCommand = vi.fn(async () => {
      throw new Error("missing");
    });

    await expect(probeLocalDependencies({ fetchImpl, runCommand })).resolves.toEqual({
      lmstudio: { ok: false, code: "lmstudio_unreachable" },
      comfyui: { ok: false, code: "comfyui_unreachable" },
      ffmpeg: { ok: false, code: "ffmpeg_not_found" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });
});
