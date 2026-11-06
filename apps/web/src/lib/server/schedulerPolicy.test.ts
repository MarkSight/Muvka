/**
 * 调度池策略（`buildPoolPolicy`）、本机端点租约与提交后是否释放调度槽的回归测试。
 *
 * 守护的契约：派发不看探活结果；任务按自己真正调用的模型落到正确的 provider 池；同一媒体目标只有
 * 一个活动写者（serialKey）；每个 owner 的个人连接有独立并发预算；本机端点（ComfyUI / LM Studio）
 * 同一时刻只允许一个在跑，抛异常后也必须释放租约。
 *
 * 历史：2026-06-23 `/system_stats` 探活抖动把在线 provider 占成不可派发，已提交任务空转，
 * 见 docs/fixlog/20260623-生成请求空转远端收不到.md；2026-06-22 改为 API 提交成功后才释放生成提交槽，
 * 见 docs/fixlog/20260622-API提交后才释放生成提交槽.md。
 * 时间控制：租约用例把 `switchWaitMs`/`timeoutMs` 收到毫秒级，不用假定时器。
 */
import { join } from "node:path";
import {
  chapters,
  createDb,
  modelBindings,
  novels,
  projects,
  providerConfigs,
  providerTrials,
  runMigrations,
  users,
} from "@muvka/db";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import type { TaskRow } from "@muvka/tasks";
import { describe, expect, it, vi } from "vitest";
import {
  buildPoolPolicy,
  effectiveConcurrency,
  getLocalEndpointLease,
  localEndpointLease,
  shouldReleaseSchedulingSlotAfterProviderSubmission,
} from "./schedulerPolicy";

/** 每个用例一套 :memory: 库，跑完迁移即可用。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

/** 造一行任务 fixture；`relatedObject` 与 `model` 留空，用例再按需覆盖。 */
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
    // 回归：`/system_stats` 探活抖动会把在线的 provider 标成「未连接」并扣住它的池，已提交的任务
    // 就这么排在队列里空转，而后端其实是好的。派发必须始终可用；真的连不上应该由发送那一步暴露，
    // 不由预检门挡住。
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
    // 回归：旧的 `video_prompt_generation` 任务类型已不再由现有代码创建（视频轨提示词改走
    // `prompt_generation`，下面单独兜），但旧版本落库的任务重启后仍要排空，且必须走对池——
    // 它跑的叙事合成用的是项目文本模型，不是视频 provider，所以既不能被视频池挡住，也不能靠视频池豁免。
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
    // 回归：视频轨的 prompt_generation 任务在叙事合成那一步调的是项目默认文本模型（见 workers.ts 的
    // synthesizeTrackNarrative），哪怕任务行上的 `task.model` 记的是该轨的视频模型（只用于提示词
    // 格式化）。修复前 poolKey() 把这类任务整个排除在池外，于是它能不限流地打单 GPU 的文本模型。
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
    // 每个池的并发取自各自 owner 的配置行，不是共享或混合值——a 的个人上限不会限制 b，反之亦然。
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
    expect(policy.serialKey?.(mediaTask("delivery_assembly", "script_episode", "sep_1"))).toBe(
      "media:video:prj_1:script_episode:sep_1",
    );
    expect(policy.serialKey?.(mediaTask("delivery_assembly", "project", "prj_1"))).toBe(
      "media:video:prj_1:project:prj_1",
    );
  });
});

describe("effectiveConcurrency（F-070：与设置页共用 resolveEffectiveConcurrency）", () => {
  it("个人覆盖 → provider 默认 → 1", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "cfg_o",
        providerId: "deepseek",
        userId: "usr_a",
        enabled: true,
        concurrency: 4,
        rateLimitPerMin: null,
        inputValues: {},
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();
    expect(effectiveConcurrency(db, "deepseek::cfg_o")).toBe(4);
    db.update(providerConfigs).set({ concurrency: null }).run();
    const defaultConcurrency = BUILTIN_PROVIDERS.find(
      (row) => row.id === "deepseek",
    )?.defaultConcurrency;
    expect(effectiveConcurrency(db, "deepseek::cfg_o")).toBe(defaultConcurrency);
    // 无配置行时至少允许一个。
    expect(effectiveConcurrency(db, "unknown_provider")).toBe(1);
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
      { switchWaitMs: 5 },
    );
    await comfyReady;

    let lmstudioStarted = false;
    const lmstudio = localEndpointLease.run(
      "lmstudio",
      async () => {
        lmstudioStarted = true;
        return "lmstudio";
      },
      { switchWaitMs: 5 },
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
        { switchWaitMs: 0 },
      ),
    ).rejects.toThrow("boom");

    await expect(
      localEndpointLease.run("lmstudio", async () => "recovered", {
        switchWaitMs: 0,
      }),
    ).resolves.toBe("recovered");
  });
});

describe("能力升级三期任务类型的池键、序列键与优先级", () => {
  const withRelated = (type: string, kind: string, id: string, extra: Partial<TaskRow> = {}) =>
    ({ ...task(type), relatedObject: { kind, id }, ...extra }) as TaskRow;

  it("精修与宫格切分与同一目标的常规出图共用 image 序列键", () => {
    const policy = buildPoolPolicy(makeDb());
    const generation = withRelated("storyboard_image_generation", "storyboard", "sb_1");
    const refinement = withRelated("image_refinement", "storyboard", "sb_1");
    const grid = withRelated("image_grid_split", "storyboard", "sb_1");
    expect(policy.serialKey?.(generation)).toBe("media:image:prj_1:storyboard:sb_1");
    expect(policy.serialKey?.(refinement)).toBe(policy.serialKey?.(generation));
    expect(policy.serialKey?.(grid)).toBe(policy.serialKey?.(generation));
  });

  it("拉片走 video 序列键、识别与配音剪辑走 audio 序列键（按拉片 / 分镜目标）", () => {
    const policy = buildPoolPolicy(makeDb());
    expect(
      policy.serialKey?.(withRelated("reference_breakdown", "reference_breakdown", "rbd_1")),
    ).toBe("media:video:prj_1:reference_breakdown:rbd_1");
    expect(
      policy.serialKey?.(withRelated("speech_transcription", "reference_breakdown", "rbd_1")),
    ).toBe("media:audio:prj_1:reference_breakdown:rbd_1");
    const tts = withRelated("tts_generation", "storyboard", "sb_1");
    const edit = withRelated("audio_candidate_edit", "storyboard", "sb_1");
    expect(policy.serialKey?.(edit)).toBe(policy.serialKey?.(tts));
  });

  it("项目包导入按目标项目、兼容预览按缓存键各自一把序列键", () => {
    const policy = buildPoolPolicy(makeDb());
    expect(
      policy.serialKey?.({ ...task("project_archive_import"), projectId: "prj_new" } as TaskRow),
    ).toBe("project-import:prj_new");
    expect(
      policy.serialKey?.({
        ...task("media_compat_preview"),
        payload: { cacheKey: "abc123" },
      } as TaskRow),
    ).toBe("media-preview:abc123");
    expect(policy.serialKey?.(task("media_compat_preview"))).toBeNull();
  });

  it("优先级：识别 1、精修 / 宫格 2、拉片 4，拉片排在视频生成之后", () => {
    const policy = buildPoolPolicy(makeDb());
    expect(policy.priority?.(task("speech_transcription"))).toBe(1);
    expect(policy.priority?.(task("audio_candidate_edit"))).toBe(1);
    expect(policy.priority?.(task("image_refinement"))).toBe(2);
    expect(policy.priority?.(task("image_grid_split"))).toBe(2);
    expect(policy.priority?.(task("reference_breakdown"))).toBe(4);
    expect(policy.priority?.(task("reference_breakdown"))).toBeGreaterThan(
      policy.priority?.(task("video_generation")) ?? 0,
    );
  });

  it("精修走图片连接池、宫格切分不进任何 provider 池、拉片落在文本连接池", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({ id: "prj_1", userId: "usr_1", name: "p", createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "cfg_img",
          providerId: "generic-image",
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
    const policy = buildPoolPolicy(db);
    expect(policy.poolKey?.(withRelated("image_refinement", "asset", "a1"))).toBe(
      "generic-image::cfg_img",
    );
    expect(policy.poolKey?.(withRelated("image_grid_split", "asset", "a1"))).toBeNull();
    expect(policy.poolKey?.(withRelated("reference_breakdown", "reference_breakdown", "r1"))).toBe(
      "deepseek::cfg_text",
    );
  });

  it("试生成按它冻结的连接配置行计池与序列键，行不存在时不进池", () => {
    const db = makeDb();
    db.insert(providerTrials)
      .values({
        id: "ptr_1",
        userId: "usr_1",
        providerConfigId: "cfg_personal",
        providerId: "personal_x",
        modelName: "m",
        kind: "image",
        state: "queued",
        credentialFingerprint: "fp",
        requestParams: {},
        createdAt: 1,
      })
      .run();
    const policy = buildPoolPolicy(db);
    const trial = {
      ...task("provider_trial"),
      projectId: "",
      relatedObject: { kind: "provider_trial", id: "ptr_1" },
    } as TaskRow;
    expect(policy.poolKey?.(trial)).toBe("personal_x::cfg_personal");
    expect(policy.serialKey?.(trial)).toBe("provider-trial:cfg_personal");
    const orphan = {
      ...trial,
      relatedObject: { kind: "provider_trial", id: "ptr_missing" },
    } as TaskRow;
    expect(policy.poolKey?.(orphan)).toBeNull();
    expect(policy.serialKey?.(orphan)).toBeNull();
  });
});
